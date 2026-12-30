/// <reference types="vite/client" />

import type { AgentHubDesktopApi } from '../../shared/desktop'
import type { AgentHubPlatformsApi } from '../../shared/platforms'

declare global {
  interface Window {
    /** Exposed by the Electron preload. Absent in a plain browser. */
    agenthubDesktop?: AgentHubDesktopApi
    /** Exposed by the Electron preload; platform launch/automation bridge. */
    agenthubPlatforms?: AgentHubPlatformsApi
  }
}

export {}
