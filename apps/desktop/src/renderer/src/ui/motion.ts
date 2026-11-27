/**
 * `motion/react` re-exports used by the shell and UI kit. Under Vitest (happy-dom) animations are
 * skipped: happy-dom's WAAPI rejects `finished` when motion cancels an animation, which surfaces as
 * unhandled AbortErrors in any test that unmounts an animating component.
 */
import { MotionGlobalConfig } from 'motion/react';

if (import.meta.env?.MODE === 'test') MotionGlobalConfig.skipAnimations = true;

export { AnimatePresence, MotionConfig, motion } from 'motion/react';
