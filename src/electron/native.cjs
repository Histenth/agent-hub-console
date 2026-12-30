'use strict';

/**
 * Minimal Win32 window embedding helpers for the Electron spike.
 *
 * One external top-level window can be re-parented as a native child of the
 * Electron BrowserWindow HWND. The caller is responsible for persisting
 * captureWindowState() BEFORE calling attachWindow(), because losing the
 * original style/parent/placement means the external window may not be
 * restorable.
 */

const koffi = require('koffi');

const user32 = koffi.load('user32.dll');
const kernel32 = koffi.load('kernel32.dll');
const gdi32 = koffi.load('gdi32.dll');

const HANDLE = koffi.pointer('HANDLE', koffi.opaque());
const HWND = koffi.alias('HWND', HANDLE);

const POINT = koffi.struct('SPIKE_POINT', { x: 'int32_t', y: 'int32_t' });
const RECT = koffi.struct('SPIKE_RECT', {
  left: 'int32_t',
  top: 'int32_t',
  right: 'int32_t',
  bottom: 'int32_t',
});
const WINDOWPLACEMENT = koffi.struct('SPIKE_WINDOWPLACEMENT', {
  length: 'uint32_t',
  flags: 'uint32_t',
  showCmd: 'uint32_t',
  ptMinPosition: POINT,
  ptMaxPosition: POINT,
  rcNormalPosition: RECT,
});

const EnumWindowsProc = koffi.proto('bool __stdcall SpikeEnumWindowsProc(HWND hwnd, intptr_t lParam)');
const AgentHubWinEventProc = koffi.proto('void __stdcall AgentHubWinEventProc(void *hWinEventHook, uint32_t event, void *hwnd, int32_t idObject, int32_t idChild, uint32_t idEventThread, uint32_t dwmsEventTime)');

const api = {
  EnumWindows: user32.func('bool __stdcall EnumWindows(SpikeEnumWindowsProc *cb, intptr_t lParam)'),
  IsWindow: user32.func('bool __stdcall IsWindow(HWND hWnd)'),
  IsWindowVisible: user32.func('bool __stdcall IsWindowVisible(HWND hWnd)'),
  IsIconic: user32.func('bool __stdcall IsIconic(HWND hWnd)'),
  IsZoomed: user32.func('bool __stdcall IsZoomed(HWND hWnd)'),
  GetWindowTextW: user32.func('int __stdcall GetWindowTextW(HWND hWnd, _Out_ char16_t *lpString, int nMaxCount)'),
  GetClassNameW: user32.func('int __stdcall GetClassNameW(HWND hWnd, _Out_ char16_t *lpString, int nMaxCount)'),
  GetWindowThreadProcessId: user32.func('uint32_t __stdcall GetWindowThreadProcessId(HWND hWnd, _Out_ uint32_t *lpdwProcessId)'),
  GetWindowLongPtrW: user32.func('intptr_t __stdcall GetWindowLongPtrW(HWND hWnd, int nIndex)'),
  SetWindowLongPtrW: user32.func('intptr_t __stdcall SetWindowLongPtrW(HWND hWnd, int nIndex, intptr_t dwNewLong)'),
  GetWindow: user32.func('HWND __stdcall GetWindow(HWND hWnd, uint32_t uCmd)'),
  GetParent: user32.func('HWND __stdcall GetParent(HWND hWnd)'),
  GetWindowRect: user32.func('bool __stdcall GetWindowRect(HWND hWnd, _Out_ SPIKE_RECT *lpRect)'),
  GetClientRect: user32.func('bool __stdcall GetClientRect(HWND hWnd, _Out_ SPIKE_RECT *lpRect)'),
  ClientToScreen: user32.func('bool __stdcall ClientToScreen(HWND hWnd, _Inout_ SPIKE_POINT *lpPoint)'),
  GetWindowPlacement: user32.func('bool __stdcall GetWindowPlacement(HWND hWnd, _Inout_ SPIKE_WINDOWPLACEMENT *lpwndpl)'),
  SetWindowPlacement: user32.func('bool __stdcall SetWindowPlacement(HWND hWnd, const SPIKE_WINDOWPLACEMENT *lpwndpl)'),
  SetWindowPos: user32.func('bool __stdcall SetWindowPos(HWND hWnd, HWND hWndInsertAfter, int X, int Y, int cx, int cy, uint32_t uFlags)'),
  SetParent: user32.func('HWND __stdcall SetParent(HWND hWndChild, HWND hWndNewParent)'),
  ShowWindow: user32.func('bool __stdcall ShowWindow(HWND hWnd, int nCmdShow)'),
  GetDpiForWindow: user32.func('uint32_t __stdcall GetDpiForWindow(HWND hWnd)'),
  GetAncestor: user32.func('HWND __stdcall GetAncestor(HWND hWnd, uint32_t gaFlags)'),
  SetForegroundWindow: user32.func('bool __stdcall SetForegroundWindow(HWND hWnd)'),
  SetWindowRgn: user32.func('int __stdcall SetWindowRgn(HWND hWnd, void *hRgn, bool bRedraw)'),
  CreateRectRgn: gdi32.func('void * __stdcall CreateRectRgn(int x1, int y1, int x2, int y2)'),
  DeleteObject: gdi32.func('bool __stdcall DeleteObject(void *hObject)'),
  SetWinEventHook: user32.func('void * __stdcall SetWinEventHook(uint32_t eventMin, uint32_t eventMax, void *hmodWinEventProc, AgentHubWinEventProc *pfnWinEventProc, uint32_t idProcess, uint32_t idThread, uint32_t dwFlags)'),
  UnhookWinEvent: user32.func('bool __stdcall UnhookWinEvent(void *hWinEventHook)'),
  GetForegroundWindow: user32.func('HWND __stdcall GetForegroundWindow()'),
  SendMessageTimeoutW: user32.func('intptr_t __stdcall SendMessageTimeoutW(HWND hWnd, uint32_t Msg, uintptr_t wParam, intptr_t lParam, uint32_t fuFlags, uint32_t uTimeout, _Out_ uintptr_t *lpdwResult)'),
  OpenProcess: kernel32.func('HANDLE __stdcall OpenProcess(uint32_t dwDesiredAccess, bool bInheritHandle, uint32_t dwProcessId)'),
  CloseHandle: kernel32.func('bool __stdcall CloseHandle(HANDLE hObject)'),
  QueryFullProcessImageNameW: kernel32.func('bool __stdcall QueryFullProcessImageNameW(HANDLE hProcess, uint32_t dwFlags, _Out_ char16_t *lpExeName, _Inout_ uint32_t *lpdwSize)'),
  GetLastError: kernel32.func('uint32_t __stdcall GetLastError()'),
  SetLastError: kernel32.func('void __stdcall SetLastError(uint32_t dwErrCode)'),
};

const GWL_STYLE = -16;
const GWL_EXSTYLE = -20;
const GW_OWNER = 4;
const GA_ROOT = 2;

const WS_POPUP = 0x80000000;
const WS_CHILD = 0x40000000;
const WS_VISIBLE = 0x10000000;
const WS_CLIPSIBLINGS = 0x04000000;
const WS_CLIPCHILDREN = 0x02000000;
const WS_CAPTION = 0x00c00000;
const WS_THICKFRAME = 0x00040000;
const WS_MINIMIZEBOX = 0x00020000;
const WS_MAXIMIZEBOX = 0x00010000;
const WS_SYSMENU = 0x00080000;
const WS_MAXIMIZE = 0x01000000;
const WS_MINIMIZE = 0x20000000;

const WS_EX_TOPMOST = 0x00000008;
const WS_EX_WINDOWEDGE = 0x00000100;
const WS_EX_CLIENTEDGE = 0x00000200;
const WS_EX_TOOLWINDOW = 0x00000080;
const WS_EX_APPWINDOW = 0x00040000;
const WS_EX_DLGMODALFRAME = 0x00000001;

const SWP_NOSIZE = 0x0001;
const SWP_NOMOVE = 0x0002;
const SWP_NOZORDER = 0x0004;
const SWP_NOACTIVATE = 0x0010;
const SWP_FRAMECHANGED = 0x0020;
const SWP_SHOWWINDOW = 0x0040;
const SWP_NOOWNERZORDER = 0x0200;
const SWP_NOSENDCHANGING = 0x0400;
const HWND_TOP = 0;
const HWND_TOPMOST = -1n;
const HWND_NOTOPMOST = -2n;

const SW_HIDE = 0;
const SW_SHOWNOACTIVATE = 4;
const SW_MINIMIZE = 6;
const SW_RESTORE = 9;

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

function hwndToBigInt(value) {
  if (typeof value === 'bigint') return value;
  if (value == null) return 0n;
  if (typeof value === 'number') return BigInt(value);
  if (typeof value === 'string') {
    const s = value.trim();
    if (!s) return 0n;
    return BigInt(s.startsWith('0x') || s.startsWith('0X') ? s : '0x' + s);
  }
  if (Buffer.isBuffer(value)) {
    if (value.length === 8) return value.readBigUInt64LE(0);
    if (value.length === 4) return BigInt(value.readUInt32LE(0));
  }
  throw new TypeError('Unsupported HWND value: ' + String(value));
}

function hex(value) {
  const n = hwndToBigInt(value);
  return '0x' + n.toString(16).toUpperCase();
}

function u32ToHex(value) {
  return '0x' + (Number(value) >>> 0).toString(16).toUpperCase().padStart(8, '0');
}

function getWindowText(hwnd) {
  const buf = Buffer.allocUnsafe(1024); // 512 UTF-16 code units
  const n = api.GetWindowTextW(hwnd, buf, 512);
  if (!n) return '';
  return koffi.decode(buf, 'char16_t', n);
}

function getClassName(hwnd) {
  const buf = Buffer.allocUnsafe(512); // 256 UTF-16 code units
  const n = api.GetClassNameW(hwnd, buf, 256);
  if (!n) return '';
  return koffi.decode(buf, 'char16_t', n);
}

function getProcessName(pid) {
  if (!pid) return null;
  let handle = 0n;
  try {
    handle = api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (!handle) return null;
    const buf = Buffer.allocUnsafe(4096);
    const size = [2048]; // characters
    const ok = api.QueryFullProcessImageNameW(handle, 0, buf, size);
    if (!ok) return null;
    const chars = Math.max(0, Math.min(2048, Number(size[0])));
    const full = koffi.decode(buf, 'char16_t', chars);
    const parts = full.split(/[\\/]/);
    return parts[parts.length - 1] || full;
  } catch {
    return null;
  } finally {
    if (handle) {
      try { api.CloseHandle(handle); } catch { /* ignore */ }
    }
  }
}

function getTitlesAndIds(hwnd) {
  const pidBox = [0];
  const tid = api.GetWindowThreadProcessId(hwnd, pidBox);
  return { pid: pidBox[0] || 0, threadId: tid };
}

function readLong(hwnd, index) {
  api.SetLastError(0);
  const prev = api.GetWindowLongPtrW(hwnd, index);
  return { value: Number(prev), error: api.GetLastError() };
}

function captureWindowState(value) {
  const hwnd = hwndToBigInt(value);
  if (!api.IsWindow(hwnd)) throw new Error('Not a window: ' + hex(hwnd));
  if (api.GetAncestor(hwnd, GA_ROOT) !== hwnd) {
    throw new Error('Target is not a top-level window: ' + hex(hwnd));
  }
  const parent = api.GetParent(hwnd) || 0n;
  const owner = api.GetWindow(hwnd, GW_OWNER) || 0n;
  const styleInfo = readLong(hwnd, GWL_STYLE);
  const exStyleInfo = readLong(hwnd, GWL_EXSTYLE);
  const rect = {};
  const client = {};
  if (!api.GetWindowRect(hwnd, rect)) throw new Error('GetWindowRect failed');
  if (!api.GetClientRect(hwnd, client)) throw new Error('GetClientRect failed');
  const origin = { x: 0, y: 0 };
  if (!api.ClientToScreen(hwnd, origin)) throw new Error('ClientToScreen failed');
  const placement = { length: koffi.sizeof(WINDOWPLACEMENT), flags: 0, showCmd: 0, ptMinPosition: { x: 0, y: 0 }, ptMaxPosition: { x: 0, y: 0 }, rcNormalPosition: { left: 0, top: 0, right: 0, bottom: 0 } };
  const havePlacement = api.GetWindowPlacement(hwnd, placement);
  const { pid, threadId } = getTitlesAndIds(hwnd);

  return {
    hwnd: hex(hwnd),
    pid,
    threadId,
    processName: getProcessName(pid),
    className: getClassName(hwnd),
    title: getWindowText(hwnd),
    parent: parent ? hex(parent) : null,
    owner: owner ? hex(owner) : null,
    style: styleInfo.value,
    exStyle: exStyleInfo.value,
    styleError: styleInfo.error,
    exStyleError: exStyleInfo.error,
    rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
    clientRect: { left: client.left, top: client.top, right: client.right, bottom: client.bottom },
    clientOrigin: { x: origin.x, y: origin.y },
    dpi: api.GetDpiForWindow(hwnd),
    visible: !!api.IsWindowVisible(hwnd),
    iconic: !!api.IsIconic(hwnd),
    zoomed: !!api.IsZoomed(hwnd),
    placement: havePlacement ? {
      flags: placement.flags,
      showCmd: placement.showCmd,
      ptMinPosition: { ...placement.ptMinPosition },
      ptMaxPosition: { ...placement.ptMaxPosition },
      rcNormalPosition: { ...placement.rcNormalPosition },
    } : null,
  };
}

function describeWindow(value) {
  const hwnd = hwndToBigInt(value);
  if (!api.IsWindow(hwnd)) return null;
  try {
    const state = captureWindowState(hwnd);
    return {
      hwnd: state.hwnd,
      pid: state.pid,
      processName: state.processName,
      className: state.className,
      title: state.title,
      parent: state.parent,
      owner: state.owner,
      style: u32ToHex(state.style),
      exStyle: u32ToHex(state.exStyle),
      rect: state.rect,
      clientRect: state.clientRect,
      clientOrigin: state.clientOrigin,
      dpi: state.dpi,
      visible: state.visible,
      iconic: state.iconic,
      zoomed: state.zoomed,
      rootHwnd: hex(api.GetAncestor(hwnd, GA_ROOT)),
    };
  } catch (err) {
    return { hwnd: hex(hwnd), error: err.message };
  }
}

/**
 * Enumerate top-level windows. Window titles commonly need a moment to become
 * non-empty after process launch, so callers will usually poll this.
 */
function enumerateWindows(options = {}) {
  const includeInvisible = options.includeInvisible === true;
  const includeEmptyTitle = options.includeEmptyTitle === true;
  const skipOwnPid = options.skipPid || 0;
  const windows = [];

  api.EnumWindows((hwnd) => {
    try {
      if (!hwnd) return true;
      if (!includeInvisible && !api.IsWindowVisible(hwnd)) return true;
      const { pid, threadId } = getTitlesAndIds(hwnd);
      if (skipOwnPid && pid === skipOwnPid) return true;
      const title = getWindowText(hwnd);
      if (!includeEmptyTitle && !title) return true;
      const style = Number(api.GetWindowLongPtrW(hwnd, GWL_STYLE));
      const exStyle = Number(api.GetWindowLongPtrW(hwnd, GWL_EXSTYLE));
      const rect = {};
      api.GetWindowRect(hwnd, rect);
      windows.push({
        hwnd: hex(hwnd),
        pid,
        threadId,
        processName: getProcessName(pid),
        className: getClassName(hwnd),
        title,
        style: u32ToHex(style),
        exStyle: u32ToHex(exStyle),
        rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
        dpi: api.GetDpiForWindow(hwnd),
        visible: true,
        iconic: !!api.IsIconic(hwnd),
        zoomed: !!api.IsZoomed(hwnd),
      });
    } catch (err) {
      // A window can disappear between EnumWindows and reading its fields.
      if (options.onError) options.onError(err);
    }
    return true;
  }, 0);

  return windows.sort((a, b) => (a.processName || '').localeCompare(b.processName || '') || a.title.localeCompare(b.title));
}

function isWindowAlive(value) {
  try { return !!api.IsWindow(hwndToBigInt(value)); } catch { return false; }
}

function getParent(value) {
  try {
    const p = api.GetParent(hwndToBigInt(value));
    return p ? hex(p) : null;
  } catch { return null; }
}

function canChildStyle(style) {
  return (Number(style) & WS_CHILD) !== 0;
}

function makeChildStyle(style) {
  const s = Number(style);
  return (
    (s & ~(WS_POPUP | WS_CAPTION | WS_THICKFRAME | WS_MINIMIZEBOX | WS_MAXIMIZEBOX | WS_SYSMENU | WS_MAXIMIZE | WS_MINIMIZE)) |
    WS_CHILD |
    WS_CLIPSIBLINGS |
    WS_VISIBLE
  ) >>> 0;
}

function makeChildExStyle(exStyle) {
  const es = Number(exStyle);
  return (es & ~(WS_EX_APPWINDOW | WS_EX_TOPMOST | WS_EX_WINDOWEDGE | WS_EX_CLIENTEDGE | WS_EX_DLGMODALFRAME)) >>> 0;
}

function setWindowVisible(value, visible) {
  const hwnd = hwndToBigInt(value);
  if (!api.IsWindow(hwnd)) return false;
  return !!api.ShowWindow(hwnd, visible ? SW_SHOWNOACTIVATE : SW_HIDE);
}

function positionTopLevel(value, bounds, options = {}) {
  const hwnd = hwndToBigInt(value);
  if (!api.IsWindow(hwnd)) throw new Error('Window is gone: ' + hex(hwnd));
  const flags = SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_NOSENDCHANGING | (options.noZorder ? SWP_NOZORDER : 0);
  const insertAfter = options.raise ? HWND_TOP : null;
  const ok = api.SetWindowPos(
    hwnd, insertAfter,
    Math.round(bounds.x), Math.round(bounds.y), Math.max(1, Math.round(bounds.width)), Math.max(1, Math.round(bounds.height)),
    flags,
  );
  if (!ok) throw new Error('SetWindowPos failed, GetLastError=' + api.GetLastError());
  return true;
}

function raiseTopLevel(value) {
  const hwnd = hwndToBigInt(value);
  if (!api.IsWindow(hwnd)) return false;
  return !!api.SetWindowPos(hwnd, HWND_TOP, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER);
}

function restoreWindow(value) {
  const hwnd = hwndToBigInt(value);
  if (!api.IsWindow(hwnd)) return false;
  return !!api.ShowWindow(hwnd, SW_RESTORE);
}

function minimizeWindow(value) {
  const hwnd = hwndToBigInt(value);
  if (!api.IsWindow(hwnd)) return false;
  api.ShowWindow(hwnd, SW_MINIMIZE);
  return !!api.IsIconic(hwnd);
}

function setTopmost(value, topmost) {
  const hwnd = hwndToBigInt(value);
  if (!api.IsWindow(hwnd)) return false;
  return !!api.SetWindowPos(hwnd, topmost ? HWND_TOPMOST : HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER);
}

let foregroundHook = null;
let foregroundCallback = null;

function watchForeground(callback) {
  stopForegroundWatch();
  if (typeof callback !== "function") return false;
  foregroundCallback = koffi.register((hook, event, hwnd) => {
    if (event !== 3) return;
    try { callback(hwnd ? hex(hwnd) : null); } catch (error) { console.error("[native] foreground watcher failed:", error.message); }
  }, koffi.pointer(AgentHubWinEventProc));
  foregroundHook = api.SetWinEventHook(3, 3, null, foregroundCallback, 0, 0, 0);
  if (!foregroundHook) {
    try { koffi.unregister(foregroundCallback); } catch { /* ignore */ }
    foregroundCallback = null;
    throw new Error("SetWinEventHook failed, GetLastError=" + api.GetLastError());
  }
  return true;
}

function stopForegroundWatch() {
  if (foregroundHook) {
    try { api.UnhookWinEvent(foregroundHook); } catch { /* ignore */ }
    foregroundHook = null;
  }
  if (foregroundCallback) {
    try { koffi.unregister(foregroundCallback); } catch { /* ignore */ }
    foregroundCallback = null;
  }
}

function setWindowClip(value, clip) {
  const hwnd = hwndToBigInt(value);
  if (!api.IsWindow(hwnd)) return false;
  if (!clip) return !!api.SetWindowRgn(hwnd, null, true);
  const windowRect = {};
  if (!api.GetWindowRect(hwnd, windowRect)) return false;
  const left = Math.max(Number(clip.left) || 0, windowRect.left);
  const top = Math.max(Number(clip.top) || 0, windowRect.top);
  const right = Math.min(Number(clip.right) || 0, windowRect.right);
  const bottom = Math.min(Number(clip.bottom) || 0, windowRect.bottom);
  // Returning to a fully visible window: clear the shape entirely.
  if (left <= windowRect.left && top <= windowRect.top && right >= windowRect.right && bottom >= windowRect.bottom) {
    return !!api.SetWindowRgn(hwnd, null, true);
  }
  const x1 = left <= windowRect.left && top <= windowRect.top && right >= windowRect.right && bottom >= windowRect.bottom ? 0 : Math.round(left - windowRect.left);
  const y1 = Math.round(top - windowRect.top);
  const x2 = right > left ? Math.round(right - windowRect.left) : x1;
  const y2 = bottom > top ? Math.round(bottom - windowRect.top) : y1;
  const region = api.CreateRectRgn(x1, y1, x2, y2);
  if (!region) return false;
  const ok = api.SetWindowRgn(hwnd, region, true);
  if (!ok) {
    try { api.DeleteObject(region); } catch { /* ignore */ }
    return false;
  }
  return true;
}

function stripResizeFrame(value) {
  const hwnd = hwndToBigInt(value);
  if (!api.IsWindow(hwnd)) return false;
  const style = Number(api.GetWindowLongPtrW(hwnd, GWL_STYLE));
  if ((style & WS_THICKFRAME) === 0) return true;
  api.SetLastError(0);
  const previous = api.SetWindowLongPtrW(hwnd, GWL_STYLE, style & ~WS_THICKFRAME);
  if (!previous && api.GetLastError()) return false;
  // A hosted window is positioned by AgentHub; removing the resize frame lets
  // it be smaller than the app's own minimum-size hint (e.g. WorkBuddy 800x600)
  // so the auxiliary lane can stay visibly beside the main Agent.
  api.SetWindowPos(
    hwnd,
    0,
    0, 0, 0, 0,
    SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED | SWP_NOOWNERZORDER,
  );
  return true;
}

function focusWindow(value) {
  const hwnd = hwndToBigInt(value);
  return !!api.SetForegroundWindow(hwnd);
}

function getForegroundWindow() {
  const fg = api.GetForegroundWindow();
  return fg ? hex(fg) : null;
}

function attachWindow(targetValue, hostValue, bounds) {
  const target = hwndToBigInt(targetValue);
  const host = hwndToBigInt(hostValue);

  if (!api.IsWindow(target)) throw new Error('Target window is gone: ' + hex(target));
  if (!api.IsWindow(host)) throw new Error('Host window is gone: ' + hex(host));
  if (target === host) throw new Error('Cannot embed a window into itself');
  if (api.GetAncestor(target, GA_ROOT) !== target) throw new Error('Target is not a top-level window: ' + hex(target));

  const state = captureWindowState(target);
  const errors = {};

  const childStyle = makeChildStyle(state.style);
  const childExStyle = makeChildExStyle(state.exStyle);

  // SetParent deliberately does not change WS_POPUP/WS_CHILD. Win32 requires
  // the child style to be set before handing the window to the new parent.
  api.SetLastError(0);
  const oldStyle = api.SetWindowLongPtrW(target, GWL_STYLE, childStyle);
  errors.setStyle = api.GetLastError();
  if (!oldStyle && errors.setStyle) {
    throw Object.assign(new Error('SetWindowLongPtr(STYLE) failed, GetLastError=' + errors.setStyle), { state });
  }

  api.SetLastError(0);
  const oldExStyle = api.SetWindowLongPtrW(target, GWL_EXSTYLE, childExStyle);
  errors.setExStyle = api.GetLastError();
  if (!oldExStyle && errors.setExStyle) {
    // style was already changed; put it back before surfacing the error
    api.SetWindowLongPtrW(target, GWL_STYLE, state.style);
    throw Object.assign(new Error('SetWindowLongPtr(EXSTYLE) failed, GetLastError=' + errors.setExStyle), { state });
  }

  api.SetLastError(0);
  const previousParent = api.SetParent(target, host);
  errors.setParent = api.GetLastError();
  const parentNow = api.GetParent(target);
  if (!parentNow || parentNow !== host) {
    // restore style before surfacing the error
    api.SetParent(target, state.parent || 0);
    api.SetWindowLongPtrW(target, GWL_EXSTYLE, state.exStyle);
    api.SetWindowLongPtrW(target, GWL_STYLE, state.style);
    throw Object.assign(new Error('SetParent failed, GetLastError=' + errors.setParent + ', parentNow=' + (parentNow ? hex(parentNow) : 'null')), { state });
  }

  if (api.IsIconic(target)) {
    api.ShowWindow(target, SW_RESTORE);
  }

  const placed = api.SetWindowPos(
    target, 0,
    Math.round(bounds.x), Math.round(bounds.y), Math.max(1, Math.round(bounds.width)), Math.max(1, Math.round(bounds.height)),
    SWP_FRAMECHANGED | SWP_NOZORDER | SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_NOOWNERZORDER,
  );
  errors.setWindowPos = placed ? 0 : api.GetLastError();

  return {
    state,
    previousParent: previousParent ? hex(previousParent) : null,
    errors,
    bounds: { x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.round(bounds.width), height: Math.round(bounds.height) },
    childStyle: u32ToHex(childStyle),
    childExStyle: u32ToHex(childExStyle),
    parentNow: hex(parentNow),
  };
}

function positionChild(targetValue, hostValue, bounds) {
  const target = hwndToBigInt(targetValue);
  const host = hwndToBigInt(hostValue);
  if (!api.IsWindow(target)) throw new Error('Target window is gone: ' + hex(target));
  if (api.GetParent(target) !== host) throw new Error('Target is not a child of the host');
  const ok = api.SetWindowPos(
    target, 0,
    Math.round(bounds.x), Math.round(bounds.y), Math.max(1, Math.round(bounds.width)), Math.max(1, Math.round(bounds.height)),
    SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
  );
  if (!ok) throw new Error('SetWindowPos failed, GetLastError=' + api.GetLastError());
  return true;
}

/**
 * Restore a window from a state saved by captureWindowState().
 * Safe to call repeatedly. Does not close or touch session content.
 */
function restoreWindowState(state, options = {}) {
  if (!state || !state.hwnd) throw new Error('No captured window state supplied');
  const target = hwndToBigInt(state.hwnd);
  const result = { hwnd: state.hwnd, skipped: false, steps: {}, errors: [] };
  if (!api.IsWindow(target)) {
    result.skipped = true;
    result.errors.push('Window no longer exists');
    return result;
  }

  const parentBefore = api.GetParent(target);
  result.steps.parentBefore = parentBefore ? hex(parentBefore) : null;

  const oldParent = state.parent ? hwndToBigInt(state.parent) : 0n;
  const newParent = oldParent && api.IsWindow(oldParent) ? oldParent : 0n;

  // First make it a top-level again, then put its original styles back.
  api.SetParent(target, newParent);
  result.steps.setParentError = api.GetLastError();
  const parentAfter = api.GetParent(target);
  result.steps.parentAfter = parentAfter ? hex(parentAfter) : null;
  if ((newParent === 0n && parentAfter) || (newParent && parentAfter !== newParent)) {
    result.errors.push('SetParent restore did not produce expected parent');
  }

  api.SetLastError(0);
  api.SetWindowLongPtrW(target, GWL_EXSTYLE, state.exStyle);
  result.steps.setExStyleError = api.GetLastError();
  api.SetLastError(0);
  api.SetWindowLongPtrW(target, GWL_STYLE, state.style);
  result.steps.setStyleError = api.GetLastError();
  if (state.owner) {
    // If the original window was owned rather than parented, SetParent above
    // may have set the owner. GetWindow(GW_OWNER) can be compared by callers.
    result.steps.note = 'Original window had owner ' + state.owner;
  }

  const r = state.rect;
  if (r) {
    api.SetWindowPos(
      target, options.noTop === true ? null : HWND_TOP,
      r.left, r.top, r.right - r.left, r.bottom - r.top,
      SWP_FRAMECHANGED | SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_NOOWNERZORDER,
    );
  }

  if (state.placement) {
    const p = {
      length: koffi.sizeof(WINDOWPLACEMENT),
      flags: state.placement.flags || 0,
      showCmd: state.placement.showCmd || 1,
      ptMinPosition: state.placement.ptMinPosition || { x: -32000, y: -32000 },
      ptMaxPosition: state.placement.ptMaxPosition || { x: -32000, y: -32000 },
      rcNormalPosition: state.placement.rcNormalPosition || { left: 0, top: 0, right: 0, bottom: 0 },
    };
    const ok = api.SetWindowPlacement(target, p);
    result.steps.setWindowPlacement = !!ok;
    result.steps.setWindowPlacementError = api.GetLastError();
  }

  if (state.iconic) {
    api.ShowWindow(target, SW_MINIMIZE);
  } else if (state.zoomed) {
    // SetWindowPlacement with showCmd=SW_SHOWMAXIMIZED normally handles this.
    // Call ShowWindow only when the window actually is not maximized anymore.
    if (!api.IsZoomed(target)) api.ShowWindow(target, 3 /* SW_MAXIMIZE */);
  } else if (state.visible && !api.IsWindowVisible(target)) {
    api.ShowWindow(target, SW_SHOWNOACTIVATE);
  }

  const after = captureWindowState(target);
  result.after = {
    parent: after.parent,
    style: u32ToHex(after.style),
    exStyle: u32ToHex(after.exStyle),
    rect: after.rect,
    visible: after.visible,
    iconic: after.iconic,
    zoomed: after.zoomed,
  };
  result.restored = (
    after.parent === (state.parent || null) &&
    after.style === (Number(state.style) >>> 0) &&
    after.exStyle === (Number(state.exStyle) >>> 0)
  );
  return result;
}

function isHung(value, timeoutMs = 300) {
  const target = hwndToBigInt(value);
  if (!api.IsWindow(target)) return true;
  const out = [0];
  api.SetLastError(0);
  const ok = api.SendMessageTimeoutW(target, 0 /* WM_NULL */, 0, 0, 0x0002 /* SMTO_ABORTIFHUNG */, timeoutMs, out);
  return !ok;
}

function getHostWindowInfo(value) {
  const hwnd = hwndToBigInt(value);
  const style = Number(api.GetWindowLongPtrW(hwnd, GWL_STYLE));
  const exStyle = Number(api.GetWindowLongPtrW(hwnd, GWL_EXSTYLE));
  const rect = {};
  const client = {};
  const origin = { x: 0, y: 0 };
  api.GetWindowRect(hwnd, rect);
  api.GetClientRect(hwnd, client);
  api.ClientToScreen(hwnd, origin);
  return {
    hwnd: hex(hwnd),
    style: u32ToHex(style),
    exStyle: u32ToHex(exStyle),
    rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
    clientRect: { left: client.left, top: client.top, right: client.right, bottom: client.bottom },
    clientOrigin: { x: origin.x, y: origin.y },
    dpi: api.GetDpiForWindow(hwnd),
    isChild: !!api.IsWindowVisible(hwnd) && (style & WS_CHILD) !== 0,
    clipChildren: (style & WS_CLIPCHILDREN) !== 0,
  };
}

module.exports = {
  constants: {
    GWL_STYLE, GWL_EXSTYLE, WS_CHILD, WS_CAPTION, WS_THICKFRAME, WS_POPUP, WS_EX_APPWINDOW,
    SWP_NOZORDER, SWP_NOACTIVATE, SWP_FRAMECHANGED, SWP_SHOWWINDOW, HWND_TOP,
    SW_SHOWNOACTIVATE, gaRoot: GA_ROOT,
  },
  hwndToBigInt,
  hex,
  enumerateWindows,
  describeWindow,
  captureWindowState,
  attachWindow,
  positionChild,
  restoreWindowState,
  focusWindow,
  setWindowVisible,
  minimizeWindow,
  setTopmost,
  setWindowClip,
  stripResizeFrame,
  watchForeground,
  stopForegroundWatch,
  positionTopLevel,
  raiseTopLevel,
  restoreWindow,
  getForegroundWindow,
  isWindowAlive,
  getParent,
  isHung,
  getHostWindowInfo,
  getWindowText,
  getClassName,
  getProcessName,
};

