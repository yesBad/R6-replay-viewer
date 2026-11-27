/**
 * Screen routing (FROZEN API): `useScreen()` + `navigate(screen, params?)`.
 * Player params: { round: RoundRef | { mock } }. Library params: { matchId? }.
 */
import type { RoundRef, ScreenId } from '@r6/shared';
import { create } from 'zustand';

export interface ScreenParams {
  round?: RoundRef | { mock: number };
  matchId?: string;
}

interface ScreenState {
  screen: ScreenId;
  params: ScreenParams;
  history: { screen: ScreenId; params: ScreenParams }[];
}

export const useScreenStore = create<ScreenState>(() => ({ screen: 'library', params: {}, history: [] }));

export function useScreen(): ScreenState {
  return useScreenStore();
}

export function navigate(screen: ScreenId, params: ScreenParams = {}): void {
  const s = useScreenStore.getState();
  useScreenStore.setState({
    screen,
    params,
    history: [...s.history, { screen: s.screen, params: s.params }].slice(-20),
  });
}

export function goBack(): void {
  const s = useScreenStore.getState();
  const prev = s.history[s.history.length - 1];
  if (!prev) {
    if (s.screen !== 'library') useScreenStore.setState({ screen: 'library', params: {} });
    return;
  }
  useScreenStore.setState({ ...prev, history: s.history.slice(0, -1) });
}
