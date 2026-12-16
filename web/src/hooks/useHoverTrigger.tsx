import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useSettings } from '../settings';

/**
 * Reusable hover-intent trigger backed by global Settings (hoverEnabled + hoverDelayMs).
 * Moving across quickly cancels cleanly; pausing for hoverDelayMs triggers with an animated underline.
 * Clicking always triggers immediately.
 */
export function useHoverTrigger(
  onTrigger: () => void,
  opts: { active?: boolean; delayMs?: number; disabled?: boolean } = {}
) {
  const { settings } = useSettings();
  const { active = false, delayMs, disabled = false } = opts;
  const effectiveDelay = delayMs ?? settings.hoverDelayMs;
  const [arming, setArming] = useState(false);
  const timerRef = useRef<number | null>(null);
  const cbRef = useRef(onTrigger);
  cbRef.current = onTrigger;

  const cancel = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setArming(false);
  }, []);

  useEffect(() => {
    if (active || disabled || !settings.hoverEnabled) cancel();
  }, [active, disabled, settings.hoverEnabled, cancel]);

  useEffect(() => cancel, [cancel]);

  const onMouseEnter = useCallback(() => {
    if (!settings.hoverEnabled || active || disabled) return;
    cancel();
    setArming(true);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setArming(false);
      cbRef.current();
    }, effectiveDelay);
  }, [settings.hoverEnabled, active, disabled, effectiveDelay, cancel]);

  const onMouseLeave = useCallback(() => {
    cancel();
  }, [cancel]);

  const onClick = useCallback(() => {
    cancel();
    if (!disabled) cbRef.current();
  }, [disabled, cancel]);

  return {
    arming,
    effectiveDelay,
    handlers: {
      onMouseEnter,
      onMouseLeave,
      onClick,
    },
  };
}

interface HoverButtonProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'onClick'> {
  active?: boolean;
  delayMs?: number;
  onTrigger: () => void;
}

export const HoverButton: React.FC<HoverButtonProps> = ({
  active = false,
  delayMs,
  disabled = false,
  onTrigger,
  className = '',
  style,
  children,
  ...rest
}) => {
  const { arming, effectiveDelay, handlers } = useHoverTrigger(onTrigger, { active, delayMs, disabled });
  const classes = [className, active ? 'active' : '', arming ? 'hover-arming' : ''].filter(Boolean).join(' ');
  const mergedStyle = delayMs
    ? ({ ...style, ['--hover-delay' as string]: `${effectiveDelay}ms` } as React.CSSProperties)
    : style;
  return (
    <button type="button" disabled={disabled} className={classes} style={mergedStyle} {...rest} {...handlers}>
      {children}
    </button>
  );
};
