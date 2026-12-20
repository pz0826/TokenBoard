export type PalettePresetId = 'harmonic' | 'monochrome' | 'vivid';

export const OTHER_COLOR = '#52525b';

export const SERIES_PALETTE = [
  '#2563eb',
  '#7c3aed',
  '#ea580c',
  '#059669',
  '#06b6d4',
  '#c026d3',
  '#d97706',
  '#14b8a6',
  '#e11d48',
  '#6366f1',
];

export interface PalettePreset {
  id: PalettePresetId;
  name: string;
  description: string;
  colors: Record<string, string>;
  ladders: {
    gemini: string[];
    gpt: string[];
    claude: string[];
    deepseek: string[];
  };
}

export const PALETTE_PRESETS: Record<PalettePresetId, PalettePreset> = {
  // Default: Cohesive family grouping WITH intentional hue-shift + strong luminance separation
  harmonic: {
    id: 'harmonic',
    name: 'Harmonic Spread',
    description: 'Cohesive model families with hue shifts for crisp separation (e.g. Sapphire → Blue → Cyan for Gemini)',
    colors: {
      // Gemini family: Deep Sapphire Indigo -> Electric Royal Blue -> Vivid Cyan-Teal -> Ice Aqua
      'gemini-4-carbon': '#1e3a8a',
      'gemini-4-hydrogen-tiered-high': '#2563eb',
      'gemini-4-hydrogen': '#2563eb',
      'gemini-4-helium': '#0284c7',
      'gemini-4-neon': '#06b6d4',
      'gemini-3.8-flash': '#67e8f9',
      'gemini-2.5-pro': '#1d4ed8',
      'gemini-2.5-flash': '#22d3ee',

      // OpenAI / GPT family: Deep Imperial Violet -> Rich Magenta-Purple -> Bright Orchid -> Soft Pink-Lavender
      'gpt-6.3-astra': '#5b21b6',
      'gpt-6.2-astra': '#a21caf',
      'gpt-6-astra': '#7c3aed',
      'gpt-6.2-sol': '#c084fc',
      'gpt-6.1-sol': '#f0abfc',
      'gpt-5.6-luna': '#9333ea',
      'codex-auto-review': '#a78bfa',

      // Claude family: Deep Rust -> Vibrant Tangerine -> Golden Amber
      'claude-opus-4-6': '#b45309',
      'claude-opus-4-5': '#b45309',
      'claude-sonnet-4-6': '#f97316',
      'claude-sonnet-4-5': '#fb923c',
      'claude-haiku-4-5': '#fbbf24',

      // DeepSeek family: Deep Forest -> Emerald -> Bright Mint
      'deepseek-reasoner': '#047857',
      'deepseek-r1': '#047857',
      'deepseek-chat': '#10b981',
      'deepseek-flash': '#34d399',

      // Tools
      antigravity: '#2563eb',
      codex: '#7c3aed',
      dsh: '#10b981',
    },
    ladders: {
      gemini: ['#1e3a8a', '#2563eb', '#06b6d4', '#67e8f9'],
      gpt: ['#5b21b6', '#a21caf', '#c084fc', '#f0abfc'],
      claude: ['#b45309', '#f97316', '#fbbf24'],
      deepseek: ['#047857', '#10b981', '#6ee7b7'],
    },
  },

  monochrome: {
    id: 'monochrome',
    name: 'Monochrome Ladders',
    description: 'Strict single-hue depth steps per model family (deepest = flagship, lightest = fast tier)',
    colors: {
      'gemini-4-carbon': '#1d4ed8',
      'gemini-4-hydrogen-tiered-high': '#3b82f6',
      'gemini-4-hydrogen': '#3b82f6',
      'gemini-4-helium': '#2563eb',
      'gemini-4-neon': '#60a5fa',
      'gemini-3.8-flash': '#bfdbfe',
      'gemini-2.5-pro': '#2563eb',
      'gemini-2.5-flash': '#93c5fd',

      'gpt-6.3-astra': '#5b21b6',
      'gpt-6.2-astra': '#7c3aed',
      'gpt-6-astra': '#8b5cf6',
      'gpt-6.2-sol': '#a78bfa',
      'gpt-6.1-sol': '#ddd6fe',
      'gpt-5.6-luna': '#9333ea',
      'codex-auto-review': '#c4b5fd',

      'claude-opus-4-6': '#c2410c',
      'claude-opus-4-5': '#c2410c',
      'claude-sonnet-4-6': '#f97316',
      'claude-sonnet-4-5': '#fb923c',
      'claude-haiku-4-5': '#fed7aa',

      'deepseek-reasoner': '#047857',
      'deepseek-r1': '#047857',
      'deepseek-chat': '#10b981',
      'deepseek-flash': '#6ee7b7',

      antigravity: '#2563eb',
      codex: '#7c3aed',
      dsh: '#10b981',
    },
    ladders: {
      gemini: ['#1d4ed8', '#3b82f6', '#60a5fa', '#bfdbfe'],
      gpt: ['#5b21b6', '#7c3aed', '#a78bfa', '#ddd6fe'],
      claude: ['#c2410c', '#f97316', '#fed7aa'],
      deepseek: ['#047857', '#10b981', '#6ee7b7'],
    },
  },

  vivid: {
    id: 'vivid',
    name: 'High Contrast Vivid',
    description: 'Maximum cross-hue distinction across every individual model (OpenRouter style)',
    colors: {
      'gemini-4-carbon': '#3b82f6',
      'gemini-4-hydrogen-tiered-high': '#14b8a6',
      'gemini-4-hydrogen': '#14b8a6',
      'gemini-4-helium': '#0ea5e9',
      'gemini-4-neon': '#06b6d4',
      'gemini-3.8-flash': '#38bdf8',
      'gemini-2.5-pro': '#2563eb',
      'gemini-2.5-flash': '#22d3ee',

      'gpt-6.3-astra': '#8b5cf6',
      'gpt-6.2-astra': '#ec4899',
      'gpt-6-astra': '#a855f7',
      'gpt-6.2-sol': '#f97316',
      'gpt-6.1-sol': '#eab308',
      'gpt-5.6-luna': '#d946ef',
      'codex-auto-review': '#94a3b8',

      'claude-opus-4-6': '#dc2626',
      'claude-opus-4-5': '#dc2626',
      'claude-sonnet-4-6': '#ef4444',
      'claude-sonnet-4-5': '#f87171',
      'claude-haiku-4-5': '#fca5a5',

      'deepseek-reasoner': '#059669',
      'deepseek-r1': '#059669',
      'deepseek-chat': '#10b981',
      'deepseek-flash': '#34d399',

      antigravity: '#3b82f6',
      codex: '#8b5cf6',
      dsh: '#10b981',
    },
    ladders: {
      gemini: ['#3b82f6', '#14b8a6', '#06b6d4', '#38bdf8'],
      gpt: ['#8b5cf6', '#ec4899', '#f97316', '#eab308'],
      claude: ['#dc2626', '#ef4444', '#fca5a5'],
      deepseek: ['#059669', '#10b981', '#34d399'],
    },
  },
};

export const EDITABLE_MODEL_GROUPS: Array<{
  family: string;
  items: Array<{ key: string; label: string }>;
}> = [
  {
    family: 'Gemini (Antigravity)',
    items: [
      { key: 'gemini-4-carbon', label: 'Gemini 4 Carbon' },
      { key: 'gemini-4-hydrogen-tiered-high', label: 'Gemini 4 Hydrogen (High)' },
      { key: 'gemini-4-neon', label: 'Gemini 4 Neon' },
      { key: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
    ],
  },
  {
    family: 'OpenAI / GPT (Codex)',
    items: [
      { key: 'gpt-6.3-astra', label: 'GPT-6.3 Astra' },
      { key: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' },
      { key: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' },
      { key: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' },
    ],
  },
  {
    family: 'Claude & DeepSeek',
    items: [
      { key: 'claude-opus-4-6', label: 'Claude Opus 4.6' },
      { key: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
      { key: 'deepseek-flash', label: 'DeepSeek Flash' },
      { key: 'deepseek-reasoner', label: 'DeepSeek Reasoner' },
    ],
  },
];

let activePresetId: PalettePresetId = 'harmonic';
let activeCustomColors: Record<string, string> = {};

export function setActivePaletteConfig(presetId: PalettePresetId, customColors: Record<string, string>) {
  activePresetId = PALETTE_PRESETS[presetId] ? presetId : 'harmonic';
  activeCustomColors = customColors || {};
}

function hashInt(str: string): number {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0;
  return Math.abs(h);
}

function normalizeColorKey(key: string): string {
  return key
    .toLowerCase()
    .replace(/\s*\(high\)\s*/g, '-tiered-high')
    .replace(/\s+/g, '-');
}

export function colorForKey(key: string, fallbackIndex = 0): string {
  if (!key || key === 'Other' || key === 'Other Models' || key === 'Other Projects') return OTHER_COLOR;

  const norm = normalizeColorKey(key);
  if (activeCustomColors[key]) return activeCustomColors[key];
  if (activeCustomColors[norm]) return activeCustomColors[norm];

  const preset = PALETTE_PRESETS[activePresetId] || PALETTE_PRESETS.harmonic;
  if (preset.colors[key]) return preset.colors[key];
  if (preset.colors[norm]) return preset.colors[norm];

  if (norm.includes('gemini')) {
    const lad = preset.ladders.gemini;
    const slot = /ultra|pro|carbon/.test(norm) ? 0 : /hydrogen/.test(norm) ? 1 : /neon/.test(norm) ? 2 : 3;
    return lad[slot % lad.length];
  }
  if (norm.includes('gpt') || norm.includes('codex') || /^o[134]/.test(norm)) {
    const lad = preset.ladders.gpt;
    const slot = /6\.3|5\.4|pro/.test(norm) ? 0 : /6\.2.*astra/.test(norm) ? 1 : /6\.2|sol/.test(norm) ? 2 : 3;
    return lad[slot % lad.length];
  }
  if (norm.includes('claude')) {
    const lad = preset.ladders.claude;
    const slot = /opus/.test(norm) ? 0 : /sonnet/.test(norm) ? 1 : 2;
    return lad[slot % lad.length];
  }
  if (norm.includes('deepseek')) {
    const lad = preset.ladders.deepseek;
    const slot = /r1|reasoner/.test(norm) ? 0 : /v3|chat/.test(norm) ? 1 : 2;
    return lad[slot % lad.length];
  }

  return SERIES_PALETTE[(hashInt(key) + fallbackIndex) % SERIES_PALETTE.length];
}

export function fmtUsd(n: number): string {
  if (!Number.isFinite(n) || n === 0) return '$0.00';
  if (n >= 1000) return '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (n >= 1) return '$' + n.toFixed(2);
  if (n >= 0.01) return '$' + n.toFixed(3);
  return '$' + n.toFixed(4);
}

export function fmtUsdCompact(n: number): string {
  if (!Number.isFinite(n) || n === 0) return '$0';
  if (n >= 1000) return `$${(n / 1000).toFixed(1)}k`;
  if (n >= 10) return `$${Math.round(n)}`;
  return `$${n.toFixed(1)}`;
}

export function fmtTokens(n: number): string {
  if (!Number.isFinite(n) || n === 0) return '0';
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 100e6 ? 1 : 2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 100e3 ? 0 : 1)}K`;
  return String(Math.round(n));
}

export function fmtTokensCompact(n: number): string {
  if (!Number.isFinite(n) || n === 0) return '0';
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${Math.round(n / 1e6)}M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}K`;
  return String(Math.round(n));
}

export function fmtInt(n: number): string {
  return Math.round(n || 0).toLocaleString('en-US');
}

export function fmtShortDate(iso: string): string {
  if (iso.includes(' ')) {
    const [, hm] = iso.split(' ');
    return hm;
  }
  const parts = iso.split('-');
  if (parts.length !== 3) return iso;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const m = Number(parts[1]) - 1;
  const d = Number(parts[2]);
  return `${months[m] ?? parts[1]} ${d}`;
}

export function fmtResetCountdown(resetsAtMs: number | null | undefined): string {
  if (!resetsAtMs || !Number.isFinite(resetsAtMs)) return '';
  const diffSec = Math.floor((resetsAtMs - Date.now()) / 1000);
  if (diffSec <= 0) return 'Resetting';
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${Math.max(1, mins)}m`;
}

export function quotaBarColor(remainingPct: number): string {
  if (remainingPct >= 50) return '#10b981';
  if (remainingPct >= 20) return '#f59e0b';
  return '#ef4444';
}

export function escHtml(str: string | number | null | undefined): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function startNativeWindowDrag(e: React.MouseEvent) {
  if (e.button !== 0) return;
  const target = e.target as HTMLElement | null;
  if (target?.closest('button, input, a, select, label, [role="option"], [role="listbox"]')) return;
  const wk = (window as unknown as { webkit?: { messageHandlers?: { windowDrag?: { postMessage: (v: string) => void } } } }).webkit;
  wk?.messageHandlers?.windowDrag?.postMessage('start');
}
