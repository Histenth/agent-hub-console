# Native window embedding findings

These findings came from the window-embed spike (2026-12-27). They are retained here because they explain the architecture.

- **SetParent** can attach an external top-level window as a child, with the right rectangle and style, but on this host the child rendered completely behind Chromium's DirectComposition content. Force-killing the host also destroyed the external child HWND; the owning process stayed alive with no window. Rejected for user session windows.
- **DWM thumbnails** registered successfully (S_OK), but rendered as solid black blocks on this Electron/WinForms host across the tested property combinations. Rejected.
- The Windows UIA probe only exposed Chromium's top-level container and a D3D pane, not the chat DOM. This is why UI automation uses the platform's own Chromium DevTools Protocol (CDP).
- **Consequence:** Browser-window embedding is not used. AgentHub tiles native top-level windows and clips them to the canvas. For WorkBuddy, AgentHub now renders a live CDP screencast inside a resizable HTML container, minimizes the source window, forwards pointer, wheel and keyboard input, and updates the source viewport through `Emulation.setDeviceMetricsOverride`. Direct pointer hover/cursor, clicks, wheel, keyboard and paste are forwarded through CDP; while mirroring there is no native-switch button, only an **嵌入视图** retry if mirror startup fails.
