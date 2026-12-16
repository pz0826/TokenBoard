import React, { useState, useRef, useEffect } from 'react';
import { DollarSign, Coins, Calendar, ChevronDown, Check } from 'lucide-react';
import type { MetaResponse, Period, Metric } from '../api';
import { HoverButton, useHoverTrigger } from '../hooks/useHoverTrigger';
import { useSettings } from '../settings';
import { startNativeWindowDrag } from '../theme';

interface FilterDropdownProps {
  value: string;
  options: Array<{ value: string; label: string }>;
  onChange: (value: string) => void;
  ariaLabel: string;
}

const DropdownOption: React.FC<{
  label: string;
  active: boolean;
  onSelect: () => void;
}> = ({ label, active, onSelect }) => {
  const { arming, handlers } = useHoverTrigger(onSelect, { active });
  return (
    <button
      type="button"
      role="option"
      aria-selected={active}
      className={['dropdown-item', active ? 'active' : '', arming ? 'hover-arming' : ''].filter(Boolean).join(' ')}
      {...handlers}
    >
      <span>{label}</span>
      {active && <Check size={13} color="var(--accent)" />}
    </button>
  );
};

const FilterDropdown: React.FC<FilterDropdownProps> = ({ value, options, onChange, ariaLabel }) => {
  const { settings } = useSettings();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  const clearCloseTimer = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const openNow = () => {
    if (!settings.dropdownHoverOpen) return;
    clearCloseTimer();
    setOpen(true);
  };

  const scheduleClose = () => {
    if (!settings.dropdownHoverOpen) return;
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      setOpen(false);
      closeTimerRef.current = null;
    }, 150);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onDocClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDocClick);
    return () => {
      clearCloseTimer();
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDocClick);
    };
  }, []);

  const current = options.find((o) => o.value === value) || options[0];

  return (
    <div
      ref={ref}
      style={{ position: 'relative' }}
      onMouseEnter={openNow}
      onMouseLeave={scheduleClose}
    >
      <button
        type="button"
        className="ctrl-btn"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <span>{current?.label ?? value}</span>
        <ChevronDown
          size={13}
          style={{
            color: 'var(--text-3)',
            transform: open ? 'rotate(180deg)' : 'none',
            transition: 'transform 0.14s ease',
          }}
        />
      </button>
      {open && (
        <div className="dropdown-bridge" onMouseEnter={openNow} onMouseLeave={scheduleClose}>
          <div className="dropdown-menu" role="listbox" aria-label={ariaLabel}>
            {options.map((opt) => (
              <DropdownOption
                key={opt.value}
                label={opt.label}
                active={opt.value === value}
                onSelect={() => {
                  onChange(opt.value);
                  setOpen(false);
                }}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  );
};

interface TopBarProps {
  meta: MetaResponse | null;
  period: Period;
  from: string;
  to: string;
  device: string;
  tool: string;
  metric: Metric;
  hideFilterBar?: boolean;
  onPeriod: (p: Period) => void;
  onFrom: (v: string) => void;
  onTo: (v: string) => void;
  onDevice: (d: string) => void;
  onTool: (t: string) => void;
  onMetric: (m: Metric) => void;
}

const PERIODS: Array<{ key: Period; label: string }> = [
  { key: 'today', label: 'Today' },
  { key: '7d', label: '7D' },
  { key: '30d', label: '30D' },
  { key: '90d', label: '90D' },
  { key: 'all', label: 'All' },
  { key: 'custom', label: 'Custom' },
];

export const TopBar: React.FC<TopBarProps> = ({
  meta,
  period,
  from,
  to,
  device,
  tool,
  metric,
  hideFilterBar = false,
  onPeriod,
  onFrom,
  onTo,
  onDevice,
  onTool,
  onMetric,
}) => {
  if (hideFilterBar) {
    return <div className="topbar-drag-spacer" onMouseDown={startNativeWindowDrag} />;
  }

  return (
    <header className="topbar-sticky" onMouseDown={startNativeWindowDrag}>
      <div className="topbar-inner">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <div className="seg" role="tablist" aria-label="Time period">
            {PERIODS.map((p) => (
              <HoverButton key={p.key} active={period === p.key} onTrigger={() => onPeriod(p.key)}>
                {p.label}
              </HoverButton>
            ))}
          </div>

          {period === 'custom' && (
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <Calendar size={13} color="var(--text-3)" />
              <input
                type="date"
                value={from}
                onChange={(e) => onFrom(e.target.value)}
                className="ctrl-btn tabular"
                style={{ padding: '4px 8px' }}
              />
              <span style={{ color: 'var(--text-3)' }}>→</span>
              <input
                type="date"
                value={to}
                onChange={(e) => onTo(e.target.value)}
                className="ctrl-btn tabular"
                style={{ padding: '4px 8px' }}
              />
            </div>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <FilterDropdown
            ariaLabel="Filter by device"
            value={device}
            onChange={onDevice}
            options={[
              { value: 'all', label: `All Devices (${meta?.devices.length || 0})` },
              ...(meta?.devices || []).map((d) => ({ value: d, label: d })),
            ]}
          />

          <FilterDropdown
            ariaLabel="Filter by tool"
            value={tool}
            onChange={onTool}
            options={[
              { value: 'all', label: 'All Tools' },
              ...(meta?.tools || []).map((t) => ({ value: t.id, label: t.label })),
            ]}
          />

          <div className="seg" role="tablist" aria-label="Display metric">
            <HoverButton active={metric === 'cost'} onTrigger={() => onMetric('cost')}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <DollarSign size={12} /> Cost
              </span>
            </HoverButton>
            <HoverButton active={metric === 'tokens'} onTrigger={() => onMetric('tokens')}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <Coins size={12} /> Tokens
              </span>
            </HoverButton>
          </div>
        </div>
      </div>
    </header>
  );
};
