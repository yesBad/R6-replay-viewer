import type { IconKey } from '@r6/shared';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GLYPH_KEYS } from './glyphs';
import {
  Badge,
  Button,
  ColorSwatch,
  formatBytes,
  formatClock,
  Icon,
  Modal,
  OperatorIcon,
  Panel,
  ProgressBar,
  Segmented,
  Select,
  Slider,
  Spinner,
  Tabs,
  TeamChip,
  ToastHost,
  Toggle,
  toast,
  useToastStore,
} from './index';

afterEach(() => {
  cleanup();
  useToastStore.setState({ toasts: [] });
});

function ToggleHarness() {
  const [v, setV] = useState(false);
  return <Toggle checked={v} onChange={setV} testId="t" />;
}

function SelectHarness() {
  const [v, setV] = useState<'low' | 'high' | 'ultra'>('low');
  return (
    <Select<'low' | 'high' | 'ultra'>
      value={v}
      onChange={setV}
      options={[
        { value: 'low', label: 'Low' },
        { value: 'high', label: 'High' },
        { value: 'ultra', label: 'Ultra' },
      ]}
      testId="sel"
    />
  );
}

function TabsHarness() {
  const [v, setV] = useState<'a' | 'b' | 'c'>('a');
  return (
    <Tabs<'a' | 'b' | 'c'>
      value={v}
      onChange={setV}
      items={[
        { id: 'a', label: 'Alpha' },
        { id: 'b', label: 'Bravo', disabled: true },
        { id: 'c', label: 'Charlie' },
      ]}
    />
  );
}

describe('formatClock / formatBytes', () => {
  it('formats round clocks like the HUD (ceil, m:ss)', () => {
    expect(formatClock(undefined)).toBe('--:--');
    expect(formatClock(Number.NaN)).toBe('--:--');
    expect(formatClock(0)).toBe('0:00');
    expect(formatClock(59.2)).toBe('1:00');
    expect(formatClock(180)).toBe('3:00');
    expect(formatClock(-4)).toBe('0:00');
  });
  it('formats byte counts', () => {
    expect(formatBytes(undefined)).toBe('—');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(5 * 1024 ** 3)).toBe('5.0 GB');
  });
});

describe('Button', () => {
  it('renders variants with the accent bar and forwards clicks/props', () => {
    const onClick = vi.fn();
    render(
      <>
        <Button variant="primary" onClick={onClick} data-testid="p">
          Play
        </Button>
        <Button active data-testid="s">
          Mode
        </Button>
        <Button variant="ghost" disabled data-testid="g">
          Off
        </Button>
      </>,
    );
    fireEvent.click(screen.getByTestId('p'));
    expect(onClick).toHaveBeenCalledOnce();
    expect(screen.getByTestId('p').dataset.variant).toBe('primary');
    expect(screen.getByTestId('p').className).toContain('after:bg-accent');
    expect(screen.getByTestId('s').dataset.active).toBe('true');
    expect((screen.getByTestId('g') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('p').getAttribute('type')).toBe('button');
  });
});

describe('Panel / TeamChip / Badge / Spinner / ProgressBar', () => {
  it('renders title, actions and body', () => {
    render(
      <Panel title="Rounds" actions={<span>act</span>} eyebrow="01">
        body
      </Panel>,
    );
    expect(screen.getByRole('heading', { name: 'Rounds' })).toBeTruthy();
    expect(screen.getByText('act')).toBeTruthy();
    expect(screen.getByText('body')).toBeTruthy();
  });
  it('uses team colour tokens', () => {
    render(
      <>
        <TeamChip team={0}>A</TeamChip>
        <TeamChip team={1}>B</TeamChip>
      </>,
    );
    expect(screen.getByText('A').className).toContain('bg-team-a');
    expect(screen.getByText('B').className).toContain('bg-team-b');
  });
  it('progress bar clamps and supports indeterminate', () => {
    const { container, rerender } = render(<ProgressBar value={0.42} />);
    const bar = container.querySelector('[role="progressbar"]') as HTMLElement;
    expect(bar.getAttribute('aria-valuenow')).toBe('42');
    expect((bar.firstElementChild as HTMLElement).style.width).toBe('42%');
    rerender(<ProgressBar value={3} />);
    expect((bar.firstElementChild as HTMLElement).style.width).toBe('100%');
    rerender(<ProgressBar value={undefined} indeterminate />);
    expect(bar.getAttribute('aria-valuenow')).toBeNull();
    expect(bar.firstElementChild?.className).toContain('animate-sx-indeterminate');
  });
  it('spinner and badge render', () => {
    render(
      <>
        <Spinner />
        <Badge tone="ok">Done</Badge>
      </>,
    );
    expect(screen.getByRole('status', { name: 'Loading' })).toBeTruthy();
    expect(screen.getByText('Done').dataset.tone).toBe('ok');
  });
});

describe('Icon / OperatorIcon fallbacks', () => {
  it('has an SVG glyph for every IconKey', () => {
    const keys: IconKey[] = ['headshot', 'kill', 'roundWin.objective', 'defuserPlanted', 'drone', 'suicide'];
    for (const k of keys) expect(GLYPH_KEYS).toContain(k);
    expect(GLYPH_KEYS.length).toBe(23);
    const { container } = render(<Icon name="headshot" size={20} />);
    const svg = container.querySelector('svg');
    expect(svg?.getAttribute('data-icon')).toBe('headshot');
    expect(svg?.getAttribute('width')).toBe('20');
    expect(container.querySelector('path')?.getAttribute('d')?.length).toBeGreaterThan(10);
  });
  it('operator icon shows initials, team bar and dead state', () => {
    const { container } = render(
      <OperatorIcon operator={{ key: 'solid_snake', name: 'Solid Snake' }} team={1} dead />,
    );
    const el = container.firstElementChild as HTMLElement;
    expect(el.textContent).toBe('SS');
    expect(el.dataset.dead).toBe('true');
    expect(el.className).toContain('grayscale');
    expect(el.querySelector('.bg-team-b')).toBeTruthy();
  });
});

describe('controls', () => {
  it('Slider shows the fill and reports changes and commits', () => {
    const onChange = vi.fn();
    const onCommit = vi.fn();
    render(
      <Slider
        value={60}
        min={50}
        max={110}
        step={1}
        onChange={onChange}
        onCommit={onCommit}
        format={(v) => `${v}°`}
        testId="fov"
      />,
    );
    const input = screen.getByTestId('fov') as HTMLInputElement;
    expect(input.style.getPropertyValue('--fill')).toBe(`${(10 / 60) * 100}%`);
    expect(screen.getByText('60°')).toBeTruthy();
    fireEvent.change(input, { target: { value: '75' } });
    expect(onChange).toHaveBeenCalledWith(75);
    fireEvent.pointerUp(input);
    expect(onCommit).toHaveBeenCalled();
  });

  it('Toggle flips aria-checked and shows ON/OFF', () => {
    render(<ToggleHarness />);
    const t = screen.getByTestId('t');
    expect(t.getAttribute('aria-checked')).toBe('false');
    expect(t.textContent).toContain('Off');
    fireEvent.click(t);
    expect(t.getAttribute('aria-checked')).toBe('true');
    expect(t.textContent).toContain('On');
  });

  it('Select cycles with arrows (wrapping) and the keyboard', () => {
    render(<SelectHarness />);
    const sel = screen.getByTestId('sel');
    fireEvent.click(screen.getByLabelText('Next'));
    expect(sel.dataset.value).toBe('high');
    fireEvent.keyDown(sel, { key: 'ArrowRight' });
    expect(sel.dataset.value).toBe('ultra');
    fireEvent.keyDown(sel, { key: 'ArrowRight' });
    expect(sel.dataset.value).toBe('low');
    fireEvent.click(screen.getByLabelText('Previous'));
    expect(sel.dataset.value).toBe('ultra');
  });

  it('Segmented marks the active option', () => {
    const onChange = vi.fn();
    render(
      <Segmented
        value={1}
        onChange={onChange}
        options={[
          { value: 0.5, label: '0.5×' },
          { value: 1, label: '1×' },
        ]}
        testId="speed"
      />,
    );
    expect(screen.getByTestId('speed-1').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByTestId('speed-0.5'));
    expect(onChange).toHaveBeenCalledWith(0.5);
  });

  it('Tabs select by click and arrow keys', () => {
    render(<TabsHarness />);
    expect(screen.getByTestId('tab-a').getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(screen.getByTestId('tab-a'), { key: 'ArrowRight' });
    // skips the disabled tab
    expect(screen.getByTestId('tab-c').getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByTestId('tab-a'));
    expect(screen.getByTestId('tab-a').getAttribute('aria-selected')).toBe('true');
  });

  it('ColorSwatch shows selection', () => {
    const onClick = vi.fn();
    render(<ColorSwatch color="#2499FF" selected onClick={onClick} label="Blue" testId="sw" />);
    const sw = screen.getByTestId('sw');
    expect(sw.getAttribute('aria-pressed')).toBe('true');
    expect(sw.querySelector('svg')).toBeTruthy();
    fireEvent.click(sw);
    expect(onClick).toHaveBeenCalled();
  });
});

describe('overlays', () => {
  it('Modal renders in a portal and closes on Escape', () => {
    const onClose = vi.fn();
    render(
      <Modal open title="Clear cache?" onClose={onClose} actions={<Button>OK</Button>}>
        Sure?
      </Modal>,
    );
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByText('Clear cache?')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  it('toast() shows in the ToastHost and can be dismissed', () => {
    render(<ToastHost />);
    act(() => {
      toast('Cache cleared', { title: 'Done', tone: 'ok', durationMs: 0 });
    });
    expect(screen.getByText('Cache cleared')).toBeTruthy();
    expect(screen.getByTestId('toast').dataset.tone).toBe('ok');
    act(() => {
      fireEvent.click(screen.getByLabelText('Dismiss'));
    });
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });
});
