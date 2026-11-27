/**
 * Props that keep a control from taking keyboard focus, so Space / Enter always reach the game hotkeys
 * instead of re-activating the last clicked button.
 */
export const noFocus = {
  tabIndex: -1,
  onMouseDown: (e: { preventDefault(): void }) => e.preventDefault(),
} as const;
