// Expanding the bounds by a ratio leaves half the extra space on each side.
export function fitViewPadding(ratio: number): `${number}%` {
  return `${50 * ratio / (1 + ratio)}%`;
}
