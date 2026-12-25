import { DEFAULT_UPLOAD_CONFIG, type SiteConfig, type ThemeMode, type ThemePresetId, type UploadConfig } from '@shared/types';
import CssBaseline from '@mui/material/CssBaseline';
import { ThemeProvider as MuiThemeProvider } from '@mui/material/styles';
import useMediaQuery from '@mui/material/useMediaQuery';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { api } from '../api/client';
import { buildCloudreveTheme } from './cloudreveTheme';

const STORAGE_MODE_KEY = 'opendrive_theme_mode_v4';
const STORAGE_PRESET_KEY = 'opendrive_theme_preset_v4';

export const DEFAULT_SITE_CONFIG: SiteConfig = {
  siteTitle: 'OpenDrive',
  siteAnnouncement: '',
  defaultThemeMode: 'system',
  defaultThemePreset: 'cloudBlue',
  defaultViewMode: 'list',
  defaultUploadDriver: 'auto',
  defaultShareExpiryDays: 7,
  concurrentDownloadAcceleration: false,
};

interface ThemeContextValue {
  siteConfig: SiteConfig;
  uploadConfig: UploadConfig;
  refreshSiteConfig: () => Promise<void>;
  applySiteConfig: (cfg: SiteConfig, syncLocalAppearance?: boolean) => void;
  applyUploadConfig: (cfg: UploadConfig) => void;
  mode: ThemeMode;
  resolvedMode: 'light' | 'dark';
  preset: ThemePresetId;
  setMode: (mode: ThemeMode) => void;
  setPreset: (preset: ThemePresetId) => void;
  toggleLightDark: () => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

function readStoredMode(): ThemeMode | null {
  try {
    const v = localStorage.getItem(STORAGE_MODE_KEY);
    if (v === 'system' || v === 'light' || v === 'dark') return v;
  } catch {
    // ignore
  }
  return null;
}

function readStoredPreset(): ThemePresetId | null {
  try {
    const v = localStorage.getItem(STORAGE_PRESET_KEY);
    if (
      v === 'cloudBlue' ||
      v === 'indigo' ||
      v === 'teal' ||
      v === 'emerald' ||
      v === 'violet' ||
      v === 'amber' ||
      v === 'rose'
    ) {
      return v;
    }
  } catch {
    // ignore
  }
  return null;
}

export function AppThemeProvider({ children }: { children: ReactNode }) {
  const prefersDark = useMediaQuery('(prefers-color-scheme: dark)');
  const [siteConfig, setSiteConfig] = useState<SiteConfig>(DEFAULT_SITE_CONFIG);
  const [uploadConfig, setUploadConfig] = useState<UploadConfig>(DEFAULT_UPLOAD_CONFIG);
  const [userMode, setUserMode] = useState<ThemeMode | null>(() => readStoredMode());
  const [userPreset, setUserPreset] = useState<ThemePresetId | null>(() => readStoredPreset());

  const mode: ThemeMode = userMode ?? siteConfig.defaultThemeMode;
  const preset: ThemePresetId = userPreset ?? siteConfig.defaultThemePreset;
  const resolvedMode: 'light' | 'dark' =
    mode === 'system' ? (prefersDark ? 'dark' : 'light') : mode;

  const setMode = useCallback((next: ThemeMode) => {
    setUserMode(next);
    try {
      localStorage.setItem(STORAGE_MODE_KEY, next);
    } catch {
      // ignore
    }
  }, []);

  const setPreset = useCallback((next: ThemePresetId) => {
    setUserPreset(next);
    try {
      localStorage.setItem(STORAGE_PRESET_KEY, next);
    } catch {
      // ignore
    }
  }, []);

  const toggleLightDark = useCallback(() => {
    setMode(resolvedMode === 'dark' ? 'light' : 'dark');
  }, [resolvedMode, setMode]);

  const applySiteConfig = useCallback((cfg: SiteConfig, syncLocalAppearance = false) => {
    setSiteConfig(cfg);
    if (syncLocalAppearance) {
      setUserMode(cfg.defaultThemeMode);
      setUserPreset(cfg.defaultThemePreset);
      try {
        localStorage.setItem(STORAGE_MODE_KEY, cfg.defaultThemeMode);
        localStorage.setItem(STORAGE_PRESET_KEY, cfg.defaultThemePreset);
      } catch {
        // ignore
      }
    }
  }, []);

  const applyUploadConfig = useCallback((cfg: UploadConfig) => {
    setUploadConfig({ ...DEFAULT_UPLOAD_CONFIG, ...cfg });
  }, []);

  const refreshSiteConfig = useCallback(async () => {
    try {
      const { siteConfig: remote, uploadConfig: remoteUpload } = await api.config.site();
      if (remote) {
        setSiteConfig(remote);
      }
      if (remoteUpload) {
        setUploadConfig({ ...DEFAULT_UPLOAD_CONFIG, ...remoteUpload });
      }
    } catch {
      // Fallback to defaults silently
    }
  }, []);

  useEffect(() => {
    void refreshSiteConfig();
  }, [refreshSiteConfig]);

  useEffect(() => {
    document.title = siteConfig.siteTitle || 'OpenDrive';
  }, [siteConfig.siteTitle]);

  const theme = useMemo(
    () => buildCloudreveTheme(resolvedMode, preset),
    [resolvedMode, preset]
  );

  const value = useMemo<ThemeContextValue>(
    () => ({
      siteConfig,
      uploadConfig,
      refreshSiteConfig,
      applySiteConfig,
      applyUploadConfig,
      mode,
      resolvedMode,
      preset,
      setMode,
      setPreset,
      toggleLightDark,
    }),
    [
      siteConfig,
      uploadConfig,
      refreshSiteConfig,
      applySiteConfig,
      applyUploadConfig,
      mode,
      resolvedMode,
      preset,
      setMode,
      setPreset,
      toggleLightDark,
    ]
  );

  return (
    <ThemeContext.Provider value={value}>
      <MuiThemeProvider theme={theme}>
        <CssBaseline />
        {children}
      </MuiThemeProvider>
    </ThemeContext.Provider>
  );
}

export function useAppTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    throw new Error('useAppTheme must be used within AppThemeProvider');
  }
  return ctx;
}
