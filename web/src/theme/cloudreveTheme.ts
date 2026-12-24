import type { ThemePresetId } from '@shared/types';
import { alpha, createTheme, type Theme } from '@mui/material/styles';

export interface ThemePresetMeta {
  id: ThemePresetId;
  label: string;
  lightPrimary: string;
  darkPrimary: string;
  lightSecondary: string;
  darkSecondary: string;
}

export const THEME_PRESETS: ThemePresetMeta[] = [
  {
    id: 'cloudBlue',
    label: '云海蓝',
    lightPrimary: '#1976d2',
    darkPrimary: '#64b5f6',
    lightSecondary: '#0288d1',
    darkSecondary: '#4fc3f7',
  },
  {
    id: 'indigo',
    label: '靛青蓝',
    lightPrimary: '#3f51b5',
    darkPrimary: '#7986cb',
    lightSecondary: '#5c6bc0',
    darkSecondary: '#9fa8da',
  },
  {
    id: 'teal',
    label: '青碧绿',
    lightPrimary: '#00897b',
    darkPrimary: '#4db6ac',
    lightSecondary: '#0097a7',
    darkSecondary: '#4dd0e1',
  },
  {
    id: 'emerald',
    label: '翡翠绿',
    lightPrimary: '#2e7d32',
    darkPrimary: '#66bb6a',
    lightSecondary: '#00897b',
    darkSecondary: '#4db6ac',
  },
  {
    id: 'violet',
    label: '紫罗兰',
    lightPrimary: '#6d28d9',
    darkPrimary: '#a78bfa',
    lightSecondary: '#7c3aed',
    darkSecondary: '#c4b5fd',
  },
  {
    id: 'amber',
    label: '琥珀橙',
    lightPrimary: '#d97706',
    darkPrimary: '#fbbf24',
    lightSecondary: '#ea580c',
    darkSecondary: '#fb923c',
  },
  {
    id: 'rose',
    label: '玫红',
    lightPrimary: '#e11d48',
    darkPrimary: '#fb7185',
    lightSecondary: '#db2777',
    darkSecondary: '#f472b6',
  },
];

export function getPresetMeta(id: ThemePresetId): ThemePresetMeta {
  return THEME_PRESETS.find((p) => p.id === id) ?? THEME_PRESETS[0]!;
}

export function buildCloudreveTheme(mode: 'light' | 'dark', presetId: ThemePresetId): Theme {
  const preset = getPresetMeta(presetId);
  const isDark = mode === 'dark';
  const primaryMain = isDark ? preset.darkPrimary : preset.lightPrimary;
  const secondaryMain = isDark ? preset.darkSecondary : preset.lightSecondary;

  const bgDefault = isDark ? '#121417' : '#f5f7fa';
  const bgPaper = isDark ? '#1c1f24' : '#ffffff';
  const hairline = isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(15, 23, 42, 0.08)';
  const subtleBg = isDark ? '#242830' : '#f0f3f8';

  return createTheme({
    palette: {
      mode,
      primary: { main: primaryMain },
      secondary: { main: secondaryMain },
      background: {
        default: bgDefault,
        paper: bgPaper,
      },
      divider: hairline,
      text: {
        primary: isDark ? '#eef2f6' : '#0f172a',
        secondary: isDark ? '#9aa4b2' : '#64748b',
      },
      success: { main: isDark ? '#4ade80' : '#16a34a' },
      warning: { main: isDark ? '#fbbf24' : '#d97706' },
      error: { main: isDark ? '#f87171' : '#dc2626' },
    },
    shape: {
      borderRadius: 10,
    },
    typography: {
      fontFamily:
        "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif",
      h5: { fontWeight: 700, letterSpacing: '-0.01em' },
      h6: { fontWeight: 700, letterSpacing: '-0.01em' },
      subtitle1: { fontWeight: 600 },
      subtitle2: { fontWeight: 600 },
      button: { textTransform: 'none', fontWeight: 600 },
    },
    components: {
      MuiCssBaseline: {
        styleOverrides: {
          body: {
            backgroundColor: bgDefault,
          },
        },
      },
      MuiPaper: {
        defaultProps: { elevation: 0 },
        styleOverrides: {
          root: {
            backgroundImage: 'none',
          },
          outlined: {
            borderColor: hairline,
          },
        },
      },
      MuiCard: {
        defaultProps: { variant: 'outlined' },
        styleOverrides: {
          root: {
            borderRadius: 12,
            borderColor: hairline,
            backgroundImage: 'none',
            boxShadow: isDark
              ? '0 1px 2px rgba(0, 0, 0, 0.25)'
              : '0 1px 3px rgba(15, 23, 42, 0.04)',
          },
        },
      },
      MuiDialog: {
        styleOverrides: {
          paper: {
            borderRadius: 14,
            border: `1px solid ${hairline}`,
            boxShadow: isDark
              ? '0 16px 48px rgba(0, 0, 0, 0.5)'
              : '0 16px 48px rgba(15, 23, 42, 0.12)',
          },
        },
      },
      MuiButton: {
        defaultProps: { disableElevation: true },
        styleOverrides: {
          root: {
            borderRadius: 8,
            paddingLeft: 14,
            paddingRight: 14,
          },
        },
      },
      MuiOutlinedInput: {
        styleOverrides: {
          root: {
            borderRadius: 8,
            '& .MuiOutlinedInput-notchedOutline': {
              borderColor: hairline,
            },
          },
        },
      },
      MuiListItemButton: {
        styleOverrides: {
          root: {
            borderRadius: 8,
            '&.Mui-selected': {
              backgroundColor: alpha(primaryMain, isDark ? 0.18 : 0.11),
              color: primaryMain,
              '& .MuiListItemIcon-root': {
                color: primaryMain,
              },
              '&:hover': {
                backgroundColor: alpha(primaryMain, isDark ? 0.24 : 0.16),
              },
            },
          },
        },
      },
      MuiTableCell: {
        styleOverrides: {
          head: {
            backgroundColor: subtleBg,
            fontWeight: 600,
            fontSize: '0.78rem',
            color: isDark ? '#9aa4b2' : '#475569',
            borderBottomColor: hairline,
          },
          body: {
            borderBottomColor: hairline,
          },
        },
      },
      MuiChip: {
        styleOverrides: {
          root: {
            fontWeight: 500,
          },
        },
      },
      MuiTooltip: {
        defaultProps: { arrow: true },
      },
      MuiLinearProgress: {
        styleOverrides: {
          root: {
            borderRadius: 999,
            backgroundColor: isDark ? 'rgba(255,255,255,0.08)' : 'rgba(15,23,42,0.08)',
          },
          bar: {
            borderRadius: 999,
          },
        },
      },
    },
  });
}
