// Bench probe `no-toolbar`: SelectedNodeOverlay's floating toolbars render
// nothing. They position themselves from the viewport transform on every frame,
// so the probe answers "how much of the pan frame is the toolbar" (P4). The
// alias is scoped to SelectedNodeOverlay in vite.config.ts.
export const NodeActionToolbar = (): null => null;
export const MultiSelectionActionToolbar = (): null => null;
export const GenerationRecordPopover = (): null => null;
