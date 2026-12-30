# AgentHub Console UI Design

The product latest visual direction (2026-12-28) is **Neutral base + iOS Liquid Glass layer**:

- Base typography and surfaces follow the AgentHub design language Preset A (no warm/yellow, no italics, weights 400/500/600).
- The interactive chrome is a Liquid Glass layer: translucent white materials, 28px rounded panels, soft cool ambient gradients, hairline white borders, and one iOS-blue tint (`#0A84FF`).
- Primary and semantic colors: iOS blue `#0A84FF`, green `#34C759`, orange `#FF9F0A`, red `#FF3B30`.
- Glass is used for the top bar, side rail, pane frames, menus, modals, toasts and floating controls. The actual platform mirror is opaque content inside its glass frame.
- Weights remain 400/500/600. Preferred stack: SF Pro / Inter / Segoe UI / PingFang SC.
- Containers are directly resizable: drag the right/bottom edge or the liquid-glass corner grip; double-click the corner grip to return to the responsive auto size.
- The layout auto-fits the available canvas for default pane sizes. Platform mirrors follow their container size through CDP viewport emulation.
- The top-bar zoom buttons were removed at the user's request; the canvas still supports pan and optional Ctrl+wheel zoom. Container edges are the primary sizing interaction.
- Component source of truth: `src/desktop/src/styles.css` (neutral base) + `src/desktop/src/glass.css` (Liquid Glass layer).

The full AgentHub design-language file remains the authority for structure and restraint; this file records the project-specific visual layer and the user's later Liquid Glass override.
