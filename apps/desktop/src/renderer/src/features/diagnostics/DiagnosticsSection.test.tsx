/**
 * Settings › Diagnostics on the built-in mock bridge (unit 124): copy works without a round, the fallback list
 * follows the registry, Check game files shows its checks.
 */
import { defaultSettings } from '@r6/shared';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../bridge';
import { DiagnosticsSection } from './DiagnosticsSection';
import { fallbacks, recordFallback } from './fallbacks';

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  fallbacks.clear();
  vi.restoreAllMocks();
});

describe('DiagnosticsSection', () => {
  it('copies diagnostics without a round and shows the report', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const spy = vi.spyOn(getBridge(), 'invoke');
    render(<DiagnosticsSection settings={defaultSettings()} />);
    expect(screen.getByTestId('diagnostics-round').textContent).toBe('No round opened yet');
    fireEvent.click(screen.getByTestId('diagnostics-copy'));
    await waitFor(() =>
      expect(screen.getByTestId('diagnostics-copy').textContent).toContain('Diagnostics copied'),
    );
    expect(screen.getByTestId('diagnostics-report').textContent).toMatch(/^R6 Replay Viewer diagnostics/);
    expect(writeText).toHaveBeenCalledOnce();
    const call = spy.mock.calls.find(([c]) => c === 'assets:diagnostics');
    const query = call?.[1] as { client?: { quality?: string; fallbacks?: unknown[] }; copy?: boolean };
    expect(query.copy).toBe(true);
    expect(query.client?.quality).toContain(defaultSettings().render.quality);
    expect(query.client?.fallbacks).toEqual([]);
  });

  it('lists the fallbacks live and clears them', async () => {
    render(<DiagnosticsSection settings={defaultSettings()} />);
    expect(screen.getByTestId('fallbacks').dataset.count).toBe('0');
    await act(async () => {
      recordFallback('weapons', 'rifle (third person)', 'proxy gun', new Error('no model'));
      recordFallback('weapons', 'rifle (third person)', 'proxy gun');
      recordFallback('sound', 'sound map', 'no game sound');
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByTestId('fallbacks').dataset.count).toBe('2'));
    const rows = screen.getAllByTestId('fallback');
    expect(rows[0]?.textContent).toContain('rifle (third person)');
    expect(rows[0]?.textContent).toContain('×2');
    expect(rows[0]?.textContent).toContain('no model');
    await act(async () => {
      fireEvent.click(screen.getByTestId('fallbacks-clear'));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByTestId('fallbacks').dataset.count).toBe('0'));
  });

  it('runs Check game files and shows the checks', async () => {
    render(<DiagnosticsSection settings={defaultSettings()} />);
    fireEvent.click(screen.getByTestId('selftest-run'));
    await waitFor(() => expect(screen.getAllByTestId('selftest-check').length).toBeGreaterThan(0));
    expect(screen.getByTestId('selftest-run')).toBeTruthy();
  });
});
