import { useEffect, useState } from 'react';

export const THEMES = [
  { id: 'system', label: 'System' },
  { id: 'graphite', label: 'Graphite' },
  { id: 'midnight', label: 'Midnight' },
  { id: 'linen', label: 'Linen' },
] as const;

export type Theme = (typeof THEMES)[number]['id'];

export const ACCENTS = [
  ['Azure', '#7da4fc'],
  ['Mint', '#55c4a3'],
  ['Violet', '#b09af8'],
  ['Amber', '#e6ae65'],
  ['Rose', '#e58ea7'],
] as const;

export function useAppearance() {
  const [theme, setTheme] = useState<Theme>(() => {
    const saved = localStorage.getItem('triad.theme');
    return THEMES.find(({ id }) => id === saved)?.id ?? 'system';
  });
  const [accent, setAccent] = useState(() => {
    const saved = localStorage.getItem('triad.accent');
    return saved && /^#[0-9a-f]{6}$/i.test(saved) ? saved : ACCENTS[0][1];
  });
  const [sidebarHidden, setSidebarHidden] = useState(
    () => localStorage.getItem('triad.sidebar') === 'hidden',
  );

  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: light)');
    const apply = () => {
      const light = theme === 'linen' || (theme === 'system' && media.matches);
      document.documentElement.classList.toggle('light', light);
      document.documentElement.dataset.theme = theme;
    };
    apply();
    media.addEventListener('change', apply);
    localStorage.setItem('triad.theme', theme);
    return () => media.removeEventListener('change', apply);
  }, [theme]);

  useEffect(() => {
    if (!/^#[0-9a-f]{6}$/i.test(accent)) return;
    const rgb = [1, 3, 5]
      .map((index) => parseInt(accent.slice(index, index + 2), 16) / 255)
      .map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
    const luminance = 0.2126 * (rgb[0] ?? 0) + 0.7152 * (rgb[1] ?? 0) + 0.0722 * (rgb[2] ?? 0);
    document.documentElement.style.setProperty('--triad-accent', accent);
    document.documentElement.style.setProperty(
      '--triad-accent-ink',
      luminance > 0.179 ? '#000000' : '#ffffff',
    );
    localStorage.setItem('triad.accent', accent);
  }, [accent]);

  useEffect(() => {
    localStorage.setItem('triad.sidebar', sidebarHidden ? 'hidden' : 'shown');
  }, [sidebarHidden]);

  return { theme, setTheme, accent, setAccent, sidebarHidden, setSidebarHidden };
}
