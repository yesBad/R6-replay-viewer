/**
 * Library filter bar (OWNER: unit 21): map / mode dropdowns, sort, and a result segmented control.
 * Hard-edged Siege X controls; the active segment gets the 4 px accent bar.
 */
import type { MatchResult } from '@r6/shared';
import { clsx } from 'clsx';
import { type ReactNode, useId } from 'react';
import {
  type FilterOptions,
  type LibraryFilters,
  RESULT_FILTERS,
  type ResultFilter,
  SORT_OPTIONS,
  type SortKey,
} from './model';

function SelectField({
  label,
  value,
  onChange,
  testId,
  children,
}: {
  label: string;
  value: string;
  onChange(v: string): void;
  testId: string;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <label
        htmlFor={id}
        className="font-display text-[11px] font-semibold uppercase tracking-[0.22em] text-slate"
      >
        {label}
      </label>
      <span className="relative block">
        <select
          id={id}
          className="h-9 w-full appearance-none truncate border border-border bg-bg/80 pr-7 pl-2.5 font-display text-sm font-semibold uppercase tracking-[0.1em] text-white outline-none transition-colors duration-150 ease-in hover:border-muted/50 focus-visible:border-accent"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          data-testid={testId}
        >
          {children}
        </select>
        <svg
          viewBox="0 0 12 12"
          width={10}
          height={10}
          className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-muted"
          aria-hidden="true"
        >
          <path d="M2 4l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.6" />
        </svg>
      </span>
    </div>
  );
}

export interface FilterBarProps {
  options: FilterOptions;
  filters: LibraryFilters;
  sort: SortKey;
  onFilters(f: LibraryFilters): void;
  onSort(s: SortKey): void;
}

export function FilterBar({ options, filters, sort, onFilters, onSort }: FilterBarProps) {
  // "All" = matches passing the map and mode filters, i.e. the sum of the result facet.
  const total = Object.values(options.results).reduce((s, n) => s + n, 0);
  const resultCount = (r: ResultFilter) => (r === 'all' ? total : options.results[r as MatchResult]);
  return (
    <div className="flex flex-col gap-3" data-testid="library-filters">
      <div className="flex gap-2">
        <SelectField
          label="Map"
          value={filters.map}
          onChange={(v) => onFilters({ ...filters, map: v })}
          testId="filter-map"
        >
          <option value="">All maps</option>
          {options.maps.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label} ({o.count})
            </option>
          ))}
        </SelectField>
        <SelectField
          label="Mode"
          value={filters.mode}
          onChange={(v) => onFilters({ ...filters, mode: v })}
          testId="filter-mode"
        >
          <option value="">All modes</option>
          {options.modes.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label} ({o.count})
            </option>
          ))}
        </SelectField>
        <SelectField label="Sort" value={sort} onChange={(v) => onSort(v as SortKey)} testId="sort">
          {SORT_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </SelectField>
      </div>
      <fieldset className="flex border border-border" data-testid="filter-result">
        <legend className="sr-only">Result</legend>
        {RESULT_FILTERS.map((r) => {
          const active = filters.result === r.value;
          const n = resultCount(r.value);
          return (
            <button
              key={r.value}
              type="button"
              aria-pressed={active}
              data-testid={`filter-result-${r.value}`}
              onClick={() => onFilters({ ...filters, result: r.value })}
              disabled={!active && r.value !== 'all' && !n}
              className={clsx(
                'relative flex h-9 flex-1 items-center justify-center gap-1.5 border-r border-border font-display text-[13px] font-semibold uppercase tracking-[0.12em] transition-colors duration-150 ease-in last:border-r-0 disabled:opacity-35',
                active ? 'bg-raised text-white' : 'text-muted hover:bg-raised/60 hover:text-white',
              )}
            >
              {r.label}
              <span className="font-num text-xs text-slate tabular">{n}</span>
              {active && <span className="absolute inset-x-0 bottom-0 h-1 bg-accent" />}
            </button>
          );
        })}
      </fieldset>
    </div>
  );
}
