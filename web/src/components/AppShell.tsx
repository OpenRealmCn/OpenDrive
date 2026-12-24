import type { QuotaStatus } from '@shared/types';
import AccountCircleOutlinedIcon from '@mui/icons-material/AccountCircleOutlined';
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft';
import ClearIcon from '@mui/icons-material/Clear';
import CloudOutlinedIcon from '@mui/icons-material/CloudOutlined';
import DarkModeOutlinedIcon from '@mui/icons-material/DarkModeOutlined';
import FolderOpenOutlinedIcon from '@mui/icons-material/FolderOpenOutlined';
import LightModeOutlinedIcon from '@mui/icons-material/LightModeOutlined';
import LinkOutlinedIcon from '@mui/icons-material/LinkOutlined';
import LogoutIcon from '@mui/icons-material/Logout';
import MenuIcon from '@mui/icons-material/Menu';
import SearchIcon from '@mui/icons-material/Search';
import SettingsOutlinedIcon from '@mui/icons-material/SettingsOutlined';
import StorageOutlinedIcon from '@mui/icons-material/StorageOutlined';
import AppBar from '@mui/material/AppBar';
import Box from '@mui/material/Box';
import Divider from '@mui/material/Divider';
import Drawer from '@mui/material/Drawer';
import IconButton from '@mui/material/IconButton';
import InputBase from '@mui/material/InputBase';
import LinearProgress from '@mui/material/LinearProgress';
import List from '@mui/material/List';
import ListItemButton from '@mui/material/ListItemButton';
import ListItemIcon from '@mui/material/ListItemIcon';
import ListItemText from '@mui/material/ListItemText';
import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import Toolbar from '@mui/material/Toolbar';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import { alpha } from '@mui/material/styles';
import useMediaQuery from '@mui/material/useMediaQuery';
import { useTheme } from '@mui/material/styles';
import { useState, type ReactNode } from 'react';
import { api, type ProbedEndpoint } from '../api/client';
import { formatBytes } from '../download/downloader';
import { useAppTheme } from '../theme/ThemeContext';
import { EndpointStatusBar } from './EndpointStatusBar';

const DRAWER_WIDTH = 248;

export type NavSection = 'files' | 'shares' | 'settings';

interface Props {
  activeNav: NavSection;
  onNavigate: (section: NavSection) => void;
  onLoggedOut: () => void;
  quota?: QuotaStatus | null;
  searchQuery?: string;
  onSearchChange?: (q: string) => void;
  endpoints?: ProbedEndpoint[];
  selectedEndpointId?: string;
  probing?: boolean;
  onSelectEndpoint?: (id: string) => void;
  onReprobeEndpoints?: () => void;
  children: ReactNode;
}

export function AppShell({
  activeNav,
  onNavigate,
  onLoggedOut,
  quota,
  searchQuery,
  onSearchChange,
  endpoints,
  selectedEndpointId,
  probing,
  onSelectEndpoint,
  onReprobeEndpoints,
  children,
}: Props) {
  const theme = useTheme();
  const isDesktop = useMediaQuery(theme.breakpoints.up('md'));
  const { siteConfig, resolvedMode, toggleLightDark } = useAppTheme();

  const [mobileOpen, setMobileOpen] = useState(false);
  const [desktopOpen, setDesktopOpen] = useState(true);
  const [accountAnchor, setAccountAnchor] = useState<HTMLElement | null>(null);

  const handleLogout = async (all = false) => {
    setAccountAnchor(null);
    try {
      await api.auth.logout(all);
    } catch {
      // ignore
    }
    onLoggedOut();
  };

  const navItems: Array<{ id: NavSection; label: string; icon: ReactNode }> = [
    { id: 'files', label: '全部文件', icon: <FolderOpenOutlinedIcon fontSize="small" /> },
    { id: 'shares', label: '分享管理', icon: <LinkOutlinedIcon fontSize="small" /> },
    { id: 'settings', label: '系统设置', icon: <SettingsOutlinedIcon fontSize="small" /> },
  ];

  const r2Metric = quota?.metrics.r2StorageBytes;
  const workerMetric = quota?.metrics.workerRequestsToday;
  const tgStats = quota?.telegramStats;

  const drawerContent = (
    <Box sx={{ display: 'flex', flexDirection: 'column', height: '100%', px: 1.5, py: 2 }}>
      {/* Brand header */}
      <Stack
        direction="row"
        sx={{ px: 1, mb: 2.5, alignItems: 'center', justifyContent: 'space-between' }}
      >
        <Stack
          direction="row"
          spacing={1.25}
          sx={{ cursor: 'pointer', minWidth: 0, alignItems: 'center' }}
          onClick={() => {
            onNavigate('files');
            setMobileOpen(false);
          }}
        >
          <Box
            sx={{
              width: 34,
              height: 34,
              borderRadius: 2.25,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              bgcolor: (t) => alpha(t.palette.primary.main, 0.14),
              color: 'primary.main',
              flexShrink: 0,
            }}
          >
            <CloudOutlinedIcon fontSize="small" />
          </Box>
          <Box sx={{ minWidth: 0 }}>
            <Typography variant="subtitle1" noWrap sx={{ lineHeight: 1.2 }}>
              {siteConfig.siteTitle || 'OpenDrive'}
            </Typography>
            <Typography variant="caption" color="text.secondary" sx={{ fontSize: '0.68rem' }}>
              Personal Cloud
            </Typography>
          </Box>
        </Stack>
        {isDesktop && (
          <Tooltip title="收起侧边栏">
            <IconButton size="small" onClick={() => setDesktopOpen(false)}>
              <ChevronLeftIcon fontSize="small" />
            </IconButton>
          </Tooltip>
        )}
      </Stack>

      {/* Primary navigation */}
      <List disablePadding sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
        {navItems.map((item) => (
          <ListItemButton
            key={item.id}
            selected={activeNav === item.id}
            onClick={() => {
              onNavigate(item.id);
              setMobileOpen(false);
            }}
            sx={{ py: 1, px: 1.5 }}
          >
            <ListItemIcon sx={{ minWidth: 36 }}>{item.icon}</ListItemIcon>
            <ListItemText
              primary={item.label}
              slotProps={{ primary: { variant: 'body2', sx: { fontWeight: activeNav === item.id ? 600 : 500 } } }}
            />
          </ListItemButton>
        ))}
      </List>

      <Box sx={{ flex: 1 }} />

      {/* Bottom Storage Capacity & Quota Card */}
      <Paper
        variant="outlined"
        sx={{
          p: 1.75,
          borderRadius: 2.5,
          bgcolor: (t) =>
            t.palette.mode === 'dark' ? 'rgba(255,255,255,0.02)' : 'rgba(15,23,42,0.02)',
        }}
      >
        <Stack direction="row" spacing={0.75} sx={{ mb: 1.25, alignItems: 'center' }}>
          <StorageOutlinedIcon sx={{ fontSize: 16, color: 'primary.main' }} />
          <Typography variant="caption" sx={{ fontWeight: 700 }}>
            存储与配额概览
          </Typography>
        </Stack>

        {r2Metric ? (
          <Stack spacing={1.25}>
            <Box>
              <Stack direction="row" sx={{ mb: 0.5, justifyContent: 'space-between' }}>
                <Typography variant="caption" color="text.secondary">
                  R2 存储
                </Typography>
                <Typography variant="caption" sx={{ fontWeight: 600 }}>
                  {formatBytes(r2Metric.used)} / {formatBytes(r2Metric.hardLimit)}
                </Typography>
              </Stack>
              <LinearProgress
                variant="determinate"
                value={r2Metric.percent}
                color={
                  r2Metric.status === 'hard'
                    ? 'error'
                    : r2Metric.status === 'soft'
                      ? 'warning'
                      : 'primary'
                }
                sx={{ height: 6 }}
              />
            </Box>

            {tgStats && (
              <Stack direction="row" sx={{ justifyContent: 'space-between' }}>
                <Typography variant="caption" color="text.secondary">
                  Telegram 归档
                </Typography>
                <Typography variant="caption" sx={{ fontWeight: 600 }}>
                  {tgStats.fileCount} 个 · {formatBytes(tgStats.usedBytes)}
                </Typography>
              </Stack>
            )}

            {workerMetric && (
              <Box>
                <Stack direction="row" sx={{ mb: 0.5, justifyContent: 'space-between' }}>
                  <Typography variant="caption" color="text.secondary">
                    今日 Worker
                  </Typography>
                  <Typography variant="caption" sx={{ fontWeight: 600 }}>
                    {workerMetric.used.toLocaleString()} / {workerMetric.hardLimit.toLocaleString()}
                  </Typography>
                </Stack>
                <LinearProgress
                  variant="determinate"
                  value={workerMetric.percent}
                  color={
                    workerMetric.status === 'hard'
                      ? 'error'
                      : workerMetric.status === 'soft'
                        ? 'warning'
                        : 'success'
                  }
                  sx={{ height: 5 }}
                />
              </Box>
            )}
          </Stack>
        ) : (
          <Typography variant="caption" color="text.secondary">
            正在读取配额...
          </Typography>
        )}
      </Paper>
    </Box>
  );

  const showDesktopDrawer = isDesktop && desktopOpen;

  return (
    <Box sx={{ display: 'flex', minHeight: '100vh', bgcolor: 'background.default' }}>
      {/* Mobile temporary drawer */}
      {!isDesktop && (
        <Drawer
          variant="temporary"
          open={mobileOpen}
          onClose={() => setMobileOpen(false)}
          slotProps={{ root: { keepMounted: true }, paper: { sx: { width: DRAWER_WIDTH, borderRight: 1, borderColor: 'divider' } } }}
        >
          {drawerContent}
        </Drawer>
      )}

      {/* Desktop persistent drawer */}
      {isDesktop && (
        <Drawer
          variant="persistent"
          open={desktopOpen}
          sx={{
            width: showDesktopDrawer ? DRAWER_WIDTH : 0,
            flexShrink: 0,
            transition: 'width 0.2s ease',
            '& .MuiDrawer-paper': {
              width: DRAWER_WIDTH,
              boxSizing: 'border-box',
              borderRight: 1,
              borderColor: 'divider',
              bgcolor: 'background.paper',
            },
          }}
        >
          {drawerContent}
        </Drawer>
      )}

      {/* Right Main Column */}
      <Box sx={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        <AppBar
          position="sticky"
          color="inherit"
          elevation={0}
          sx={{
            bgcolor: (t) => alpha(t.palette.background.paper, 0.85),
            backdropFilter: 'blur(12px)',
            borderBottom: 1,
            borderColor: 'divider',
          }}
        >
          <Toolbar sx={{ gap: 1.5, minHeight: { xs: 58, sm: 64 } }}>
            {(!isDesktop || !desktopOpen) && (
              <IconButton
                edge="start"
                onClick={() => (isDesktop ? setDesktopOpen(true) : setMobileOpen(true))}
              >
                <MenuIcon />
              </IconButton>
            )}

            {/* Pill Search Bar */}
            {onSearchChange !== undefined ? (
              <Box
                sx={{
                  flex: 1,
                  maxWidth: 460,
                  display: 'flex',
                  alignItems: 'center',
                  px: 1.75,
                  py: 0.5,
                  borderRadius: '999px',
                  bgcolor: (t) =>
                    t.palette.mode === 'dark' ? 'rgba(255,255,255,0.06)' : '#f0f3f8',
                  border: 1,
                  borderColor: 'transparent',
                  '&:focus-within': {
                    borderColor: 'primary.main',
                    bgcolor: 'background.paper',
                  },
                }}
              >
                <SearchIcon sx={{ fontSize: 18, color: 'text.secondary', mr: 1 }} />
                <InputBase
                  value={searchQuery ?? ''}
                  onChange={(e) => onSearchChange(e.target.value)}
                  placeholder="搜索文件或目录..."
                  fullWidth
                  sx={{ fontSize: '0.875rem' }}
                />
                {searchQuery && (
                  <IconButton size="small" onClick={() => onSearchChange('')} sx={{ p: 0.25 }}>
                    <ClearIcon sx={{ fontSize: 16 }} />
                  </IconButton>
                )}
              </Box>
            ) : (
              <Typography variant="subtitle1" sx={{ flex: 1 }}>
                {activeNav === 'shares' ? '分享管理' : !isDesktop ? '系统控制台' : '系统设置与控制台'}
              </Typography>
            )}

            <Box sx={{ flex: 1, display: onSearchChange !== undefined ? { xs: 'none', sm: 'block' } : 'block' }} />

            {/* Download Endpoint Selector */}
            {endpoints && onSelectEndpoint && onReprobeEndpoints && (
              <EndpointStatusBar
                endpoints={endpoints}
                selectedId={selectedEndpointId ?? ''}
                probing={Boolean(probing)}
                onSelect={onSelectEndpoint}
                onReprobe={onReprobeEndpoints}
                compact={!isDesktop}
              />
            )}

            {/* Light / Dark mode toggle */}
            <Tooltip title={resolvedMode === 'dark' ? '切换浅色模式' : '切换深色模式'}>
              <IconButton onClick={toggleLightDark} size="small">
                {resolvedMode === 'dark' ? (
                  <LightModeOutlinedIcon fontSize="small" />
                ) : (
                  <DarkModeOutlinedIcon fontSize="small" />
                )}
              </IconButton>
            </Tooltip>

            {/* Account menu */}
            <Tooltip title="管理员账号">
              <IconButton size="small" onClick={(e) => setAccountAnchor(e.currentTarget)}>
                <AccountCircleOutlinedIcon />
              </IconButton>
            </Tooltip>
            <Menu
              anchorEl={accountAnchor}
              open={Boolean(accountAnchor)}
              onClose={() => setAccountAnchor(null)}
              slotProps={{ paper: { sx: { minWidth: 180, borderRadius: 2, mt: 1 } } }}
            >
              <MenuItem
                onClick={() => {
                  setAccountAnchor(null);
                  onNavigate('settings');
                }}
              >
                <ListItemIcon>
                  <SettingsOutlinedIcon fontSize="small" />
                </ListItemIcon>
                <ListItemText>系统设置</ListItemText>
              </MenuItem>
              <Divider />
              <MenuItem onClick={() => void handleLogout(false)}>
                <ListItemIcon>
                  <LogoutIcon fontSize="small" />
                </ListItemIcon>
                <ListItemText>退出登录</ListItemText>
              </MenuItem>
              <MenuItem sx={{ color: 'error.main' }} onClick={() => void handleLogout(true)}>
                <ListItemIcon sx={{ color: 'error.main' }}>
                  <LogoutIcon fontSize="small" />
                </ListItemIcon>
                <ListItemText>全部设备下线</ListItemText>
              </MenuItem>
            </Menu>
          </Toolbar>
        </AppBar>

        {/* Main Page Content */}
        <Box component="main" sx={{ flex: 1, p: { xs: 2, sm: 3 }, maxWidth: 1440, width: '100%', mx: 'auto' }}>
          {children}
        </Box>
      </Box>
    </Box>
  );
}
