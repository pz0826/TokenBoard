import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import type { Metric, Period } from './api';
import { setActivePaletteConfig, type PalettePresetId } from './theme';

export interface UserSettings {
  hoverEnabled: boolean;
  hoverDelayMs: number;
  dropdownHoverOpen: boolean;
  palettePreset: PalettePresetId;
  customColors: Record<string, string>;
  defaultPeriod: Exclude<Period, 'custom'>;
  defaultMetric: Metric;
}

export const DEFAULT_SETTINGS: UserSettings = {
  hoverEnabled: true,
  hoverDelayMs: 300,
  dropdownHoverOpen: true,
  palettePreset: 'harmonic',
  customColors: {},
  defaultPeriod: '30d',
  defaultMetric: 'cost',
};

const STORAGE_KEY = 'tokenboard-settings-v1';

function loadSavedSettings(): UserSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<UserSettings>;
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      hoverDelayMs: Math.min(800, Math.max(100, Number(parsed.hoverDelayMs ?? DEFAULT_SETTINGS.hoverDelayMs))),
      customColors: parsed.customColors && typeof parsed.customColors === 'object' ? parsed.customColors : {},
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

interface SettingsContextValue {
  settings: UserSettings;
  paletteVersion: number;
  updateSettings: (patch: Partial<UserSettings>) => void;
  setCustomColor: (key: string, hex: string) => void;
  resetColors: () => void;
  resetAllSettings: () => void;
}

const SettingsContext = createContext<SettingsContextValue>({
  settings: DEFAULT_SETTINGS,
  paletteVersion: 0,
  updateSettings: () => {},
  setCustomColor: () => {},
  resetColors: () => {},
  resetAllSettings: () => {},
});

export const SettingsProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [settings, setSettings] = useState<UserSettings>(() => {
    const s = loadSavedSettings();
    setActivePaletteConfig(s.palettePreset, s.customColors);
    return s;
  });
  const [paletteVersion, setPaletteVersion] = useState(0);

  useEffect(() => {
    setActivePaletteConfig(settings.palettePreset, settings.customColors);
    document.documentElement.style.setProperty('--hover-delay', `${settings.hoverDelayMs}ms`);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch {}
  }, [settings]);

  const updateSettings = useCallback((patch: Partial<UserSettings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      if (patch.palettePreset !== undefined || patch.customColors !== undefined) {
        setActivePaletteConfig(next.palettePreset, next.customColors);
        setPaletteVersion((v) => v + 1);
      }
      return next;
    });
  }, []);

  const setCustomColor = useCallback((key: string, hex: string) => {
    setSettings((prev) => {
      const nextColors = { ...prev.customColors, [key]: hex };
      setActivePaletteConfig(prev.palettePreset, nextColors);
      setPaletteVersion((v) => v + 1);
      return { ...prev, customColors: nextColors };
    });
  }, []);

  const resetColors = useCallback(() => {
    setSettings((prev) => {
      setActivePaletteConfig(prev.palettePreset, {});
      setPaletteVersion((v) => v + 1);
      return { ...prev, customColors: {} };
    });
  }, []);

  const resetAllSettings = useCallback(() => {
    setActivePaletteConfig(DEFAULT_SETTINGS.palettePreset, DEFAULT_SETTINGS.customColors);
    setSettings(DEFAULT_SETTINGS);
    setPaletteVersion((v) => v + 1);
  }, []);

  return (
    <SettingsContext.Provider
      value={{ settings, paletteVersion, updateSettings, setCustomColor, resetColors, resetAllSettings }}
    >
      {children}
    </SettingsContext.Provider>
  );
};

export function useSettings() {
  return useContext(SettingsContext);
}
