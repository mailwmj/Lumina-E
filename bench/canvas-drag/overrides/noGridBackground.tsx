// Bench A/B probe (--probe no-grid): the grid background costs a full-screen
// gradient repaint per zoom frame, so the probe removes it entirely.
export const CanvasGridBackground = () => null;
