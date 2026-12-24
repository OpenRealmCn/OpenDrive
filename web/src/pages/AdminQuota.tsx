import {
  DEFAULT_UPLOAD_CONFIG,
  type DownloadEndpoint,
  type FileViewMode,
  type QuotaMetric,
  type QuotaStatus,
  type R2DownloadMode,
  type ShareItem,
  type SiteConfig,
  type ThemeMode,
  type ThemePresetId,
  type UploadConfig,
  type UploadDriverChoice,
} from '@shared/types';
import AddIcon from '@mui/icons-material/Add';
import CheckIcon from '@mui/icons-material/Check';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import DashboardOutlinedIcon from '@mui/icons-material/DashboardOutlined';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutlined';
import DnsOutlinedIcon from '@mui/icons-material/DnsOutlined';
import EditOutlinedIcon from '@mui/icons-material/EditOutlined';
import LogoutIcon from '@mui/icons-material/Logout';
import PaletteOutlinedIcon from '@mui/icons-material/PaletteOutlined';
import RefreshIcon from '@mui/icons-material/Refresh';
import SaveOutlinedIcon from '@mui/icons-material/SaveOutlined';
import SecurityOutlinedIcon from '@mui/icons-material/SecurityOutlined';
import SpeedIcon from '@mui/icons-material/Speed';
import StarOutlineIcon from '@mui/icons-material/StarBorderOutlined';
import StorageOutlinedIcon from '@mui/icons-material/StorageOutlined';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import Divider from '@mui/material/Divider';
import FormControlLabel from '@mui/material/FormControlLabel';
import IconButton from '@mui/material/IconButton';
import LinearProgress from '@mui/material/LinearProgress';
import MenuItem from '@mui/material/MenuItem';
import Paper from '@mui/material/Paper';
import Slider from '@mui/material/Slider';
import Snackbar from '@mui/material/Snackbar';
import Stack from '@mui/material/Stack';
import Switch from '@mui/material/Switch';
import Tab from '@mui/material/Tab';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableContainer from '@mui/material/TableContainer';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import Tabs from '@mui/material/Tabs';
import TextField from '@mui/material/TextField';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import useMediaQuery from '@mui/material/useMediaQuery';
import { useTheme } from '@mui/material/styles';
import { useCallback, useEffect, useState } from 'react';
import { api, probeSingleEndpoint, type ProbedEndpoint } from '../api/client';
import { AppShell, type NavSection } from '../components/AppShell';
import { WebDavSettingsCard } from '../components/WebDavSettingsCard';
import { formatBytes } from '../download/downloader';
import { THEME_PRESETS } from '../theme/cloudreveTheme';
import { DEFAULT_SITE_CONFIG, useAppTheme } from '../theme/ThemeContext';

export type AdminTabKey = 'overview' | 'appearance' | 'storage' | 'endpoints' | 'shares';

interface Props {
  initialTab?: AdminTabKey;
  onNavigate: (section: NavSection) => void;
  onLoggedOut: () => void;
}

const GIB = 1024 * 1024 * 1024;

function MetricCard({
  title,
  metric,
  isBytes = false,
  subtitle,
}: {
  title: string;
  metric: QuotaMetric;
  isBytes?: boolean;
  subtitle?: string;
}) {
  const fmt = (v: number) => (isBytes ? formatBytes(v) : v.toLocaleString());
  const color: 'success' | 'warning' | 'error' =
    metric.status === 'hard' ? 'error' : metric.status === 'soft' ? 'warning' : 'success';
  const statusLabel =
    metric.status === 'hard' ? '硬上限' : metric.status === 'soft' ? '软预警' : '正常';

  return (
    <Card>
      <CardContent sx={{ p: 2.25 }}>
        <Stack direction="row" sx={{ mb: 1, alignItems: 'center', justifyContent: 'space-between' }}>
          <Typography variant="subtitle2">{title}</Typography>
          <Chip size="small" label={statusLabel} color={color} variant="outlined" sx={{ height: 22 }} />
        </Stack>
        <Typography variant="h6" sx={{ mb: 0.5 }}>
          {fmt(metric.used)}
          <Typography component="span" variant="caption" color="text.secondary" sx={{ ml: 0.75 }}>
            / {metric.hardLimit > 0 ? fmt(metric.hardLimit) : '不限'}
          </Typography>
        </Typography>
        <LinearProgress
          variant="determinate"
          value={Math.min(100, metric.percent)}
          color={color === 'success' ? 'primary' : color}
          sx={{ height: 7, my: 1 }}
        />
        <Stack direction="row" sx={{ justifyContent: 'space-between' }}>
          <Typography variant="caption" color="text.secondary">
            {subtitle || `软上限 ${fmt(metric.softLimit)}`}
          </Typography>
          <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600 }}>
            {metric.percent}%
          </Typography>
        </Stack>
      </CardContent>
    </Card>
  );
}

export function AdminQuota({ initialTab = 'overview', onNavigate, onLoggedOut }: Props) {
  const theme = useTheme();
  const isDesktop = useMediaQuery(theme.breakpoints.up('md'));
  const { applySiteConfig, applyUploadConfig, setMode, setPreset } = useAppTheme();

  const [tab, setTab] = useState<AdminTabKey>(initialTab);
  const [status, setStatus] = useState<QuotaStatus | null>(null);
  const [shares, setShares] = useState<ShareItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [snack, setSnack] = useState('');

  // Editable form states
  const [siteForm, setSiteForm] = useState<SiteConfig>(DEFAULT_SITE_CONFIG);
  const [uploadForm, setUploadForm] = useState<UploadConfig>(DEFAULT_UPLOAD_CONFIG);
  const [r2Mode, setR2Mode] = useState<R2DownloadMode>('presigned');
  const [readOnly, setReadOnly] = useState(false);
  const [shareCache, setShareCache] = useState(false);
  const [softGiB, setSoftGiB] = useState(8.5);
  const [hardGiB, setHardGiB] = useState(9.5);
  const [maxSoftGiB, setMaxSoftGiB] = useState(9.2);
  const [maxHardGiB, setMaxHardGiB] = useState(9.5);

  const [endpoints, setEndpoints] = useState<DownloadEndpoint[]>([]);
  const [probeMap, setProbeMap] = useState<Record<string, ProbedEndpoint>>({});
  const [probingAll, setProbingAll] = useState(false);

  // Endpoint editor dialog
  const [epDialogOpen, setEpDialogOpen] = useState(false);
  const [editingEpIdx, setEditingEpIdx] = useState<number | null>(null);
  const [epForm, setEpForm] = useState({
    id: '',
    name: '',
    baseUrl: '',
    priority: '100',
    monthlyQuotaGiB: '',
    isCdn: false,
    enabled: true,
  });

  // Share revoke confirmation
  const [revokeTarget, setRevokeTarget] = useState<ShareItem | null>(null);
  const [copiedToken, setCopiedToken] = useState<string | null>(null);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  const hydrateFromStatus = useCallback((q: QuotaStatus) => {
    setStatus(q);
    if (q.siteConfig) setSiteForm(q.siteConfig);
    if (q.uploadConfig) setUploadForm({ ...DEFAULT_UPLOAD_CONFIG, ...q.uploadConfig });
    setR2Mode(q.r2DownloadMode);
    setReadOnly(q.readOnlyCircuitBreaker);
    setShareCache(q.publicShareCacheEnabled);
    setEndpoints(q.endpoints);
    if (q.r2RoutingLimits) {
      setSoftGiB(Math.round((q.r2RoutingLimits.softLimitBytes / GIB) * 10) / 10);
      setHardGiB(Math.round((q.r2RoutingLimits.hardLimitBytes / GIB) * 10) / 10);
      setMaxSoftGiB(Math.floor((q.r2RoutingLimits.maxSoftLimitBytes / GIB) * 10) / 10);
      setMaxHardGiB(Math.floor((q.r2RoutingLimits.maxHardLimitBytes / GIB) * 10) / 10);
    }
  }, []);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [q, sh] = await Promise.all([api.admin.quota(), api.shares.list()]);
      hydrateFromStatus(q);
      setShares(sh.shares);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载控制台数据失败');
    } finally {
      setLoading(false);
    }
  }, [hydrateFromStatus]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const saveAppearance = async () => {
    setSaving(true);
    setError('');
    try {
      const updated = await api.admin.updateSettings({
        siteConfig: {
          siteTitle: siteForm.siteTitle,
          siteAnnouncement: siteForm.siteAnnouncement,
          defaultThemeMode: siteForm.defaultThemeMode,
          defaultThemePreset: siteForm.defaultThemePreset,
          defaultViewMode: siteForm.defaultViewMode,
        },
      });
      hydrateFromStatus(updated);
      if (updated.siteConfig) {
        applySiteConfig(updated.siteConfig, true);
      }
      setSnack('站点与外观配置已保存并立即生效');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const saveStorage = async () => {
    setSaving(true);
    setError('');
    try {
      const softBytes = Math.round(softGiB * GIB);
      const hardBytes = Math.round(hardGiB * GIB);
      const updated = await api.admin.updateSettings({
        r2DownloadMode: r2Mode,
        readOnlyCircuitBreaker: readOnly,
        publicShareCacheEnabled: shareCache,
        r2SoftLimitBytes: softBytes,
        r2HardLimitBytes: hardBytes,
        siteConfig: {
          defaultUploadDriver: siteForm.defaultUploadDriver,
        },
        uploadConfig: uploadForm,
      });
      hydrateFromStatus(updated);
      if (updated.siteConfig) applySiteConfig(updated.siteConfig, false);
      if (updated.uploadConfig) applyUploadConfig(updated.uploadConfig);
      setSnack('存储与分流策略已保存');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const saveEndpoints = async (listToSave: DownloadEndpoint[] = endpoints) => {
    setSaving(true);
    setError('');
    try {
      const updated = await api.admin.updateSettings({
        downloadEndpoints: listToSave,
      });
      hydrateFromStatus(updated);
      setSnack('下载加速节点已保存');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存下载节点失败');
    } finally {
      setSaving(false);
    }
  };

  const saveShareDefaults = async (expiryDays: number | null) => {
    setSaving(true);
    setError('');
    try {
      const updated = await api.admin.updateSettings({
        siteConfig: { defaultShareExpiryDays: expiryDays },
      });
      hydrateFromStatus(updated);
      if (updated.siteConfig) applySiteConfig(updated.siteConfig, false);
      setSnack('默认分享有效期已更新');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const probeEndpoint = async (ep: DownloadEndpoint) => {
    const res = await probeSingleEndpoint(ep);
    setProbeMap((prev) => ({ ...prev, [ep.id]: res }));
  };

  const probeAllEndpoints = async () => {
    setProbingAll(true);
    try {
      const results = await Promise.all(endpoints.map(probeSingleEndpoint));
      const map: Record<string, ProbedEndpoint> = {};
      for (const r of results) map[r.id] = r;
      setProbeMap(map);
    } finally {
      setProbingAll(false);
    }
  };

  const openAddEndpoint = () => {
    setEditingEpIdx(null);
    setEpForm({
      id: `dl-node-${endpoints.length + 1}`,
      name: '',
      baseUrl: 'https://',
      priority: String(Math.max(10, endpoints.length * 10 + 10)),
      monthlyQuotaGiB: '',
      isCdn: true,
      enabled: true,
    });
    setEpDialogOpen(true);
  };

  const openEditEndpoint = (idx: number) => {
    const ep = endpoints[idx]!;
    setEditingEpIdx(idx);
    setEpForm({
      id: ep.id,
      name: ep.name,
      baseUrl: ep.baseUrl,
      priority: String(ep.priority),
      monthlyQuotaGiB:
        ep.monthlyQuotaBytes !== null ? String(Math.round((ep.monthlyQuotaBytes / GIB) * 10) / 10) : '',
      isCdn: Boolean(ep.isCdn),
      enabled: ep.enabled,
    });
    setEpDialogOpen(true);
  };

  const submitEndpointDialog = (e: React.FormEvent) => {
    e.preventDefault();
    const quotaNum = Number(epForm.monthlyQuotaGiB);
    const nextEp: DownloadEndpoint = {
      id: epForm.id.trim(),
      name: epForm.name.trim(),
      baseUrl: epForm.baseUrl.trim().replace(/\/+$/, ''),
      priority: Number.isFinite(Number(epForm.priority)) ? Number(epForm.priority) : 100,
      monthlyQuotaBytes:
        epForm.monthlyQuotaGiB.trim() && Number.isFinite(quotaNum) && quotaNum > 0
          ? Math.round(quotaNum * GIB)
          : null,
      isCdn: epForm.isCdn,
      enabled: epForm.enabled,
    };
    const nextList =
      editingEpIdx === null
        ? [...endpoints, nextEp]
        : endpoints.map((item, i) => (i === editingEpIdx ? nextEp : item));
    setEndpoints(nextList);
    setEpDialogOpen(false);
    void saveEndpoints(nextList);
  };

  const handleSetDefaultEndpoint = (idx: number) => {
    const nextList = endpoints.map((ep, i) => ({
      ...ep,
      priority: i === idx ? 1 : Math.max(10, ep.priority === 1 ? 100 : ep.priority),
    }));
    setEndpoints(nextList);
    void saveEndpoints(nextList);
  };

  const handleToggleEndpoint = (idx: number) => {
    const nextList = endpoints.map((ep, i) => (i === idx ? { ...ep, enabled: !ep.enabled } : ep));
    setEndpoints(nextList);
    void saveEndpoints(nextList);
  };

  const handleDeleteEndpoint = (idx: number) => {
    if (endpoints.length <= 1) return;
    const nextList = endpoints.filter((_ep, i) => i !== idx);
    setEndpoints(nextList);
    void saveEndpoints(nextList);
  };

  const confirmRevokeShare = async () => {
    if (!revokeTarget) return;
    try {
      await api.shares.revoke(revokeTarget.token);
      setShares((prev) => prev.filter((s) => s.token !== revokeTarget.token));
      setRevokeTarget(null);
      setSnack('分享链接已撤销');
    } catch (err) {
      setError(err instanceof Error ? err.message : '撤销失败');
    }
  };

  const copyShareUrl = async (share: ShareItem) => {
    const full = share.url.startsWith('http') ? share.url : `${window.location.origin}${share.url}`;
    await navigator.clipboard.writeText(full);
    setCopiedToken(share.token);
    window.setTimeout(() => setCopiedToken(null), 1800);
  };

  const handleRevokeAllSessions = async () => {
    try {
      await api.auth.logout(true);
    } catch {
      // ignore
    }
    onLoggedOut();
  };

  return (
    <AppShell
      activeNav={tab === 'shares' ? 'shares' : 'settings'}
      onNavigate={onNavigate}
      onLoggedOut={onLoggedOut}
      quota={status}
    >
      <Stack spacing={2.5}>
        <Stack direction="row" sx={{ gap: 1, alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}>
          <Box>
            <Typography variant="h5">系统控制台</Typography>
            <Typography variant="body2" color="text.secondary">
              管理站点外观、存储分流、下载加速节点、外链分享与免费额度保护
            </Typography>
          </Box>
          <Button
            variant="outlined"
            size="small"
            startIcon={<RefreshIcon />}
            onClick={() => void loadAll()}
            disabled={loading}
          >
            刷新状态
          </Button>
        </Stack>

        {error && (
          <Alert severity="error" onClose={() => setError('')}>
            {error}
          </Alert>
        )}

        {status?.readOnlyCircuitBreaker && (
          <Alert severity="warning">
            只读保护熔断器当前处于开启状态：所有写入和上传操作已被拦截，可在「存储与分流策略」中关闭。
          </Alert>
        )}

        {loading && !status ? (
          <Stack sx={{ py: 10, alignItems: 'center' }}>
            <CircularProgress size={32} />
          </Stack>
        ) : (
          <Box
            sx={{
              display: 'flex',
              flexDirection: { xs: 'column', md: 'row' },
              gap: 3,
              alignItems: 'flex-start',
            }}
          >
            {/* Structured Cloudreve v4 Settings Tabs */}
            <Paper
              variant="outlined"
              sx={{
                width: { xs: '100%', md: 220 },
                flexShrink: 0,
                borderRadius: 3,
                overflow: 'hidden',
              }}
            >
              <Tabs
                orientation={isDesktop ? 'vertical' : 'horizontal'}
                variant="scrollable"
                scrollButtons="auto"
                value={tab}
                onChange={(_e, v) => setTab(v as AdminTabKey)}
                sx={{
                  '& .MuiTab-root': {
                    justifyContent: isDesktop ? 'flex-start' : 'center',
                    minHeight: 48,
                    textAlign: 'left',
                    px: 2,
                  },
                }}
              >
                <Tab
                  value="overview"
                  icon={<DashboardOutlinedIcon fontSize="small" />}
                  iconPosition="start"
                  label="系统概览与配额"
                />
                <Tab
                  value="appearance"
                  icon={<PaletteOutlinedIcon fontSize="small" />}
                  iconPosition="start"
                  label="站点与外观"
                />
                <Tab
                  value="storage"
                  icon={<StorageOutlinedIcon fontSize="small" />}
                  iconPosition="start"
                  label="存储与分流策略"
                />
                <Tab
                  value="endpoints"
                  icon={<DnsOutlinedIcon fontSize="small" />}
                  iconPosition="start"
                  label="下载加速节点"
                />
                <Tab
                  value="shares"
                  icon={<SecurityOutlinedIcon fontSize="small" />}
                  iconPosition="start"
                  label="分享与安全"
                />
              </Tabs>
            </Paper>

            {/* Tab Panels */}
            <Box sx={{ flex: 1, minWidth: 0, width: '100%' }}>
              {/* TAB 1: Overview & Quota */}
              {tab === 'overview' && status && (
                <Stack spacing={2.5}>
                  <Box
                    sx={{
                      display: 'grid',
                      gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, 1fr)', lg: 'repeat(3, 1fr)' },
                      gap: 2,
                    }}
                  >
                    <MetricCard
                      title="Cloudflare R2 存储用量"
                      metric={status.metrics.r2StorageBytes}
                      isBytes
                      subtitle={`自动分流软上限 ${formatBytes(status.metrics.r2StorageBytes.softLimit)}`}
                    />
                    <MetricCard
                      title="Worker 今日请求数"
                      metric={status.metrics.workerRequestsToday}
                      subtitle={`UTC ${status.dateUtc} · 软上限 ${status.metrics.workerRequestsToday.softLimit.toLocaleString()}`}
                    />
                    <MetricCard
                      title="R2 本月 Class A 操作"
                      metric={status.metrics.r2ClassAMonth}
                      subtitle={`${status.monthUtc} 写入/列举类操作`}
                    />
                    <MetricCard
                      title="R2 本月 Class B 操作"
                      metric={status.metrics.r2ClassBMonth}
                      subtitle={`${status.monthUtc} 读取类操作`}
                    />
                    <MetricCard
                      title="D1 今日估算写入"
                      metric={status.metrics.d1WritesToday}
                    />
                    <MetricCard
                      title="CDN 本月出站流量"
                      metric={status.metrics.cdnEgressMonth}
                      isBytes
                    />
                  </Box>

                  {/* Telegram Storage Status Card */}
                  <Card>
                    <CardContent sx={{ p: 2.5 }}>
                      <Stack
                        direction={{ xs: 'column', sm: 'row' }}
                        spacing={2} sx={{ alignItems: { xs: 'flex-start', sm: 'center' }, justifyContent: 'space-between' }}
                      >
                        <Box>
                          <Stack direction="row" spacing={1} sx={{ mb: 0.5, alignItems: 'center' }}>
                            <Typography variant="subtitle1">Telegram 私有频道存储引擎</Typography>
                            <Chip
                              size="small"
                              label={
                                status.telegramStats?.enabled && status.telegramStats?.configured
                                  ? '运行中'
                                  : '未配置'
                              }
                              color={
                                status.telegramStats?.enabled && status.telegramStats?.configured
                                  ? 'success'
                                  : 'default'
                              }
                            />
                          </Stack>
                          <Typography variant="body2" color="text.secondary">
                            频道 ID：{status.telegramStats?.channelIdMasked || '未设置'} · Bot 池：{status.telegramStats?.botCount ?? 0} 个 · 单片 19 MiB 并发分片与 Range 拼装
                          </Typography>
                        </Box>

                        <Stack direction="row" spacing={3}>
                          <Box>
                            <Typography variant="caption" color="text.secondary">
                              已归档文件
                            </Typography>
                            <Typography variant="h6">
                              {status.telegramStats?.fileCount ?? 0} 个
                            </Typography>
                          </Box>
                          <Box>
                            <Typography variant="caption" color="text.secondary">
                              已存总大小
                            </Typography>
                            <Typography variant="h6">
                              {formatBytes(status.telegramStats?.usedBytes ?? 0)}
                            </Typography>
                          </Box>
                          <Box>
                            <Typography variant="caption" color="text.secondary">
                              本月上传分片
                            </Typography>
                            <Typography variant="h6">{status.telegramUploadsMonth}</Typography>
                          </Box>
                          {status.dedupStats && (
                            <Box>
                              <Typography variant="caption" color="text.secondary">
                                秒传去重节省空间
                              </Typography>
                              <Typography variant="h6" color="success.main">
                                {formatBytes(status.dedupStats.savedBytes)}
                                {status.dedupStats.dedupFileCount > 0
                                  ? ` (${status.dedupStats.dedupFileCount} 份复用)`
                                  : ''}
                              </Typography>
                            </Box>
                          )}
                        </Stack>
                      </Stack>
                    </CardContent>
                  </Card>
                </Stack>
              )}

              {/* TAB 2: Site & Appearance */}
              {tab === 'appearance' && (
                <Card>
                  <CardContent sx={{ p: 3 }}>
                    <Stack spacing={3}>
                      <Box>
                        <Typography variant="h6">站点信息与外观主题</Typography>
                        <Typography variant="body2" color="text.secondary">
                          配置持久化至 D1，全站（含登录页与公开分享页）加载时自动应用
                        </Typography>
                      </Box>

                      <TextField
                        label="站点标题"
                        value={siteForm.siteTitle}
                        onChange={(e) => setSiteForm((s) => ({ ...s, siteTitle: e.target.value }))}
                        fullWidth
                        size="small"
                        helperText="显示在侧边栏顶部、浏览器标签页与登录页"
                      />

                      <TextField
                        label="站点公告 / 副标题（可选）"
                        value={siteForm.siteAnnouncement}
                        onChange={(e) =>
                          setSiteForm((s) => ({ ...s, siteAnnouncement: e.target.value }))
                        }
                        fullWidth
                        size="small"
                        multiline
                        minRows={2}
                        placeholder="留空则不显示顶部公告条"
                      />

                      <Divider />

                      <Box>
                        <Typography variant="subtitle2" sx={{ mb: 1 }}>
                          默认明暗模式
                        </Typography>
                        <ToggleButtonGroup
                          exclusive
                          size="small"
                          value={siteForm.defaultThemeMode}
                          onChange={(_e, val) => {
                            if (val) {
                              const next = val as ThemeMode;
                              setSiteForm((s) => ({ ...s, defaultThemeMode: next }));
                              setMode(next);
                            }
                          }}
                        >
                          <ToggleButton value="system">跟随系统</ToggleButton>
                          <ToggleButton value="light">浅色模式</ToggleButton>
                          <ToggleButton value="dark">深色模式</ToggleButton>
                        </ToggleButtonGroup>
                      </Box>

                      <Box>
                        <Typography variant="subtitle2" sx={{ mb: 1.25 }}>
                          默认主题配色（Cloudreve v4 预设）
                        </Typography>
                        <Stack direction="row" spacing={1.25} sx={{ gap: 1.25, flexWrap: 'wrap' }}>
                          {THEME_PRESETS.map((p) => {
                            const selected = siteForm.defaultThemePreset === p.id;
                            return (
                              <Paper
                                key={p.id}
                                variant="outlined"
                                onClick={() => {
                                  setSiteForm((s) => ({
                                    ...s,
                                    defaultThemePreset: p.id as ThemePresetId,
                                  }));
                                  setPreset(p.id);
                                }}
                                sx={{
                                  px: 1.5,
                                  py: 1,
                                  borderRadius: 2.5,
                                  cursor: 'pointer',
                                  display: 'flex',
                                  alignItems: 'center',
                                  gap: 1,
                                  borderColor: selected ? p.lightPrimary : 'divider',
                                  borderWidth: selected ? 2 : 1,
                                }}
                              >
                                <Box
                                  sx={{
                                    width: 20,
                                    height: 20,
                                    borderRadius: '50%',
                                    bgcolor: p.lightPrimary,
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    color: '#fff',
                                  }}
                                >
                                  {selected && <CheckIcon sx={{ fontSize: 13 }} />}
                                </Box>
                                <Typography variant="body2" sx={{ fontWeight: selected ? 700 : 500 }}>
                                  {p.label}
                                </Typography>
                              </Paper>
                            );
                          })}
                        </Stack>
                      </Box>

                      <Box>
                        <Typography variant="subtitle2" sx={{ mb: 1 }}>
                          默认文件列表视图
                        </Typography>
                        <ToggleButtonGroup
                          exclusive
                          size="small"
                          value={siteForm.defaultViewMode}
                          onChange={(_e, val) => {
                            if (val) setSiteForm((s) => ({ ...s, defaultViewMode: val as FileViewMode }));
                          }}
                        >
                          <ToggleButton value="list">列表视图</ToggleButton>
                          <ToggleButton value="grid">网格卡片视图</ToggleButton>
                        </ToggleButtonGroup>
                      </Box>

                      <Box>
                        <Button
                          variant="contained"
                          startIcon={<SaveOutlinedIcon />}
                          disabled={saving}
                          onClick={() => void saveAppearance()}
                        >
                          {saving ? '保存中...' : '保存站点与外观设置'}
                        </Button>
                      </Box>
                    </Stack>
                  </CardContent>
                </Card>
              )}

              {/* TAB 3: Storage & Routing */}
              {tab === 'storage' && (
                <Card>
                  <CardContent sx={{ p: 3 }}>
                    <Stack spacing={3}>
                      <Box>
                        <Typography variant="h6">存储与分流策略</Typography>
                        <Typography variant="body2" color="text.secondary">
                          控制默认上传驱动、R2 下载模式及免费额度自动分流阈值
                        </Typography>
                      </Box>

                      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
                        <TextField
                          select
                          label="默认上传驱动"
                          size="small"
                          fullWidth
                          value={siteForm.defaultUploadDriver}
                          onChange={(e) =>
                            setSiteForm((s) => ({
                              ...s,
                              defaultUploadDriver: e.target.value as UploadDriverChoice,
                            }))
                          }
                        >
                          <MenuItem value="auto">自动分流 (R2 优先，超软上限切 Telegram)</MenuItem>
                          <MenuItem value="r2">固定使用 Cloudflare R2</MenuItem>
                          <MenuItem value="telegram">固定使用 Telegram 私有频道</MenuItem>
                        </TextField>

                        <TextField
                          select
                          label="R2 下载模式"
                          size="small"
                          fullWidth
                          value={r2Mode}
                          onChange={(e) => setR2Mode(e.target.value as R2DownloadMode)}
                        >
                          <MenuItem value="presigned">预签名直链 (推荐，零 Worker 流量)</MenuItem>
                          <MenuItem value="proxy">Worker 代理流式传输</MenuItem>
                        </TextField>
                      </Stack>

                      <Divider />

                      <Box>
                        <Typography variant="subtitle2" gutterBottom>
                          R2 自动分流软上限：{softGiB.toFixed(1)} GiB（超过后自动模式切到 Telegram）
                        </Typography>
                        <Slider
                          value={softGiB}
                          min={1}
                          max={Math.min(maxSoftGiB, hardGiB)}
                          step={0.1}
                          valueLabelDisplay="auto"
                          onChange={(_e, v) => setSoftGiB(v as number)}
                        />
                      </Box>

                      <Box>
                        <Typography variant="subtitle2" gutterBottom>
                          R2 免费额度硬上限：{hardGiB.toFixed(1)} GiB（最大安全值 {maxHardGiB.toFixed(1)} GiB，防止超出 10 GB 免费额度）
                        </Typography>
                        <Slider
                          value={hardGiB}
                          min={Math.max(1, softGiB)}
                          max={maxHardGiB}
                          step={0.1}
                          valueLabelDisplay="auto"
                          onChange={(_e, v) => setHardGiB(v as number)}
                        />
                      </Box>

                      <Divider />

                      <Stack spacing={1}>
                        <FormControlLabel
                          control={
                            <Switch
                              checked={shareCache}
                              onChange={(e) => setShareCache(e.target.checked)}
                            />
                          }
                          label="启用公开分享小文件（≤ 20 MiB）CDN 边缘缓存"
                        />
                        <FormControlLabel
                          control={
                            <Switch
                              color="error"
                              checked={readOnly}
                              onChange={(e) => setReadOnly(e.target.checked)}
                            />
                          }
                          label="开启只读保护熔断器（紧急拦截一切上传、新建与删除操作）"
                        />
                      </Stack>


                      <Divider />

                      <Box>
                        <Typography variant="subtitle1" sx={{ mb: 0.5, fontWeight: 600 }}>
                          上传并发与重试策略
                        </Typography>
                        <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
                          控制 Telegram / 本地代理分片上传的并发通道数、429 全局频控自适应降级与断网重试参数（保存后立即对前端生效）
                        </Typography>

                        <Box
                          sx={{
                            display: 'grid',
                            gap: 2,
                            gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, 1fr)', md: 'repeat(3, 1fr)' },
                          }}
                        >
                          <TextField
                            label="Telegram 并发通道数"
                            type="number"
                            size="small"
                            value={uploadForm.telegramConcurrency}
                            onChange={(e) =>
                              setUploadForm((prev) => ({
                                ...prev,
                                telegramConcurrency: Math.max(1, Math.min(6, Number(e.target.value) || 1)),
                              }))
                            }
                            slotProps={{ htmlInput: { min: 1, max: 6, step: 1 } }}
                            helperText="范围 1–6（默认 3，配合多 Bot 池可设 4–6）"
                          />
                          <TextField
                            label="本地 / 代理并发通道数"
                            type="number"
                            size="small"
                            value={uploadForm.proxyConcurrency}
                            onChange={(e) =>
                              setUploadForm((prev) => ({
                                ...prev,
                                proxyConcurrency: Math.max(1, Math.min(8, Number(e.target.value) || 1)),
                              }))
                            }
                            slotProps={{ htmlInput: { min: 1, max: 8, step: 1 } }}
                            helperText="自托管本地磁盘分片并发（1–8，默认 4）"
                          />
                          <TextField
                            label="单片最大重试次数"
                            type="number"
                            size="small"
                            value={uploadForm.maxRetries}
                            onChange={(e) =>
                              setUploadForm((prev) => ({
                                ...prev,
                                maxRetries: Math.max(1, Math.min(10, Number(e.target.value) || 1)),
                              }))
                            }
                            slotProps={{ htmlInput: { min: 1, max: 10, step: 1 } }}
                            helperText="网络异常/超时重试上限（1–10，默认 5；断网暂停不计次）"
                          />
                          <TextField
                            label="重试基础退避 (ms)"
                            type="number"
                            size="small"
                            value={uploadForm.retryBaseDelayMs}
                            onChange={(e) =>
                              setUploadForm((prev) => ({
                                ...prev,
                                retryBaseDelayMs: Math.max(500, Math.min(10000, Number(e.target.value) || 1500)),
                              }))
                            }
                            slotProps={{ htmlInput: { min: 500, max: 10000, step: 250 } }}
                            helperText="指数退避基础间隔（500–10000 ms，默认 1500）"
                          />
                          <TextField
                            label="单请求无进度超时 (秒)"
                            type="number"
                            size="small"
                            value={uploadForm.stallTimeoutSec}
                            onChange={(e) =>
                              setUploadForm((prev) => ({
                                ...prev,
                                stallTimeoutSec: Math.max(15, Math.min(300, Number(e.target.value) || 60)),
                              }))
                            }
                            slotProps={{ htmlInput: { min: 15, max: 300, step: 5 } }}
                            helperText="无字节进度超过此时长自动中断重试（15–300s，默认 60）"
                          />
                          <TextField
                            label="恢复并发连续成功阈值"
                            type="number"
                            size="small"
                            value={uploadForm.stepUpSuccessThreshold}
                            onChange={(e) =>
                              setUploadForm((prev) => ({
                                ...prev,
                                stepUpSuccessThreshold: Math.max(2, Math.min(30, Number(e.target.value) || 8)),
                              }))
                            }
                            slotProps={{ htmlInput: { min: 2, max: 30, step: 1 } }}
                            helperText="降级后连续成功 N 片自动回升并发（2–30，默认 8）"
                          />
                        </Box>

                        <Stack spacing={0.5} sx={{ mt: 1.5 }}>
                          <FormControlLabel
                            control={
                              <Switch
                                checked={uploadForm.instantUploadEnabled !== false}
                                onChange={(e) =>
                                  setUploadForm((prev) => ({
                                    ...prev,
                                    instantUploadEnabled: e.target.checked,
                                  }))
                                }
                              />
                            }
                            label="启用秒传（上传前比对 SHA-256，相同文件零流量复用存储）"
                          />
                          <FormControlLabel
                            control={
                              <Switch
                                checked={uploadForm.autoDowngradeOn429}
                                onChange={(e) =>
                                  setUploadForm((prev) => ({
                                    ...prev,
                                    autoDowngradeOn429: e.target.checked,
                                  }))
                                }
                              />
                            }
                            label="触发 Telegram 429 频控时自动全局冷却并降级并发（每次 -1，最低 1 路）"
                          />
                        </Stack>
                      </Box>

                      <Alert
                        severity={
                          status?.telegramStats?.enabled && status?.telegramStats?.configured
                            ? 'success'
                            : 'warning'
                        }
                      >
                        Telegram 私有频道状态：
                        {status?.telegramStats?.enabled && status?.telegramStats?.configured
                          ? `已就绪（频道 ${status.telegramStats.channelIdMasked}，已配置 ${status.telegramStats.botCount} 个 Bot，已归档 ${status.telegramStats.fileCount} 个文件）`
                          : '未启用或缺少 Bot Token / Channel ID'}
                      </Alert>

                      <Box>
                        <Button
                          variant="contained"
                          startIcon={<SaveOutlinedIcon />}
                          disabled={saving}
                          onClick={() => void saveStorage()}
                        >
                          {saving ? '保存中...' : '保存存储与分流设置'}
                        </Button>
                      </Box>
                    </Stack>
                  </CardContent>
                </Card>
              )}
              {tab === 'storage' && <WebDavSettingsCard onNotify={(msg) => setSnack(msg)} />}

              {/* TAB 4: Download Endpoints */}
              {tab === 'endpoints' && (
                <Stack spacing={2}>
                  <Stack direction="row" sx={{ gap: 1, alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}>
                    <Box>
                      <Typography variant="h6">下载加速节点</Typography>
                      <Typography variant="body2" color="text.secondary">
                        支持配置默认 Cloudflare 节点以及已备案域名的 EdgeOne / ESA 国内加速节点（优先级数值越小越优先）
                      </Typography>
                    </Box>
                    <Stack direction="row" spacing={1}>
                      <Button
                        variant="outlined"
                        size="small"
                        startIcon={<SpeedIcon />}
                        disabled={probingAll}
                        onClick={() => void probeAllEndpoints()}
                      >
                        {probingAll ? '测速中...' : '全部测速'}
                      </Button>
                      <Button
                        variant="contained"
                        size="small"
                        startIcon={<AddIcon />}
                        onClick={openAddEndpoint}
                      >
                        添加节点
                      </Button>
                    </Stack>
                  </Stack>

                  {endpoints.map((ep, idx) => {
                    const probed = probeMap[ep.id];
                    const isDefault =
                      ep.priority === Math.min(...endpoints.map((x) => x.priority));
                    return (
                      <Card key={`${ep.id}-${idx}`}>
                        <CardContent sx={{ p: 2.25 }}>
                          <Stack
                            direction={{ xs: 'column', sm: 'row' }}
                            spacing={1.5} sx={{ alignItems: { xs: 'flex-start', sm: 'center' }, justifyContent: 'space-between' }}
                          >
                            <Box sx={{ minWidth: 0 }}>
                              <Stack direction="row" spacing={1} sx={{ gap: 0.75, alignItems: 'center', flexWrap: 'wrap' }}>
                                <Typography variant="subtitle1">{ep.name}</Typography>
                                {isDefault && (
                                  <Chip size="small" label="默认优先" color="primary" sx={{ height: 20 }} />
                                )}
                                {ep.isCdn && (
                                  <Chip size="small" label="CDN 节点" variant="outlined" sx={{ height: 20 }} />
                                )}
                                {probed && (
                                  <Chip
                                    size="small"
                                    label={
                                      probed.healthy && probed.latencyMs !== null
                                        ? `${probed.latencyMs}ms`
                                        : '离线'
                                    }
                                    color={
                                      probed.healthy
                                        ? probed.latencyMs !== null && probed.latencyMs < 350
                                          ? 'success'
                                          : 'warning'
                                        : 'error'
                                    }
                                    variant="outlined"
                                    sx={{ height: 20 }}
                                  />
                                )}
                              </Stack>
                              <Typography variant="body2" color="text.secondary" sx={{ mt: 0.25 }}>
                                {ep.baseUrl}
                              </Typography>
                              <Typography variant="caption" color="text.secondary">
                                ID: {ep.id} · 优先级: {ep.priority} · 月配额:{' '}
                                {ep.monthlyQuotaBytes ? formatBytes(ep.monthlyQuotaBytes) : '不限'}
                              </Typography>
                            </Box>

                            <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
                              <Tooltip title="测速">
                                <IconButton size="small" onClick={() => void probeEndpoint(ep)}>
                                  <SpeedIcon fontSize="small" />
                                </IconButton>
                              </Tooltip>
                              {!isDefault && (
                                <Tooltip title="设为默认优先">
                                  <IconButton size="small" onClick={() => handleSetDefaultEndpoint(idx)}>
                                    <StarOutlineIcon fontSize="small" />
                                  </IconButton>
                                </Tooltip>
                              )}
                              <Tooltip title="编辑">
                                <IconButton size="small" onClick={() => openEditEndpoint(idx)}>
                                  <EditOutlinedIcon fontSize="small" />
                                </IconButton>
                              </Tooltip>
                              <Tooltip title={endpoints.length <= 1 ? '至少保留一个节点' : '删除'}>
                                <span>
                                  <IconButton
                                    size="small"
                                    color="error"
                                    disabled={endpoints.length <= 1}
                                    onClick={() => handleDeleteEndpoint(idx)}
                                  >
                                    <DeleteOutlineIcon fontSize="small" />
                                  </IconButton>
                                </span>
                              </Tooltip>
                              <Switch
                                size="small"
                                checked={ep.enabled}
                                onChange={() => handleToggleEndpoint(idx)}
                              />
                            </Stack>
                          </Stack>
                        </CardContent>
                      </Card>
                    );
                  })}
                </Stack>
              )}

              {/* TAB 5: Shares & Security */}
              {tab === 'shares' && (
                <Stack spacing={2.5}>
                  <Card>
                    <CardContent sx={{ p: 2.5 }}>
                      <Stack
                        direction={{ xs: 'column', sm: 'row' }}
                        spacing={2} sx={{ alignItems: { xs: 'flex-start', sm: 'center' }, justifyContent: 'space-between' }}
                      >
                        <Box>
                          <Typography variant="subtitle1">默认外链分享有效期</Typography>
                          <Typography variant="body2" color="text.secondary">
                            创建新分享弹窗时的默认选中项
                          </Typography>
                        </Box>
                        <TextField
                          select
                          size="small"
                          sx={{ minWidth: 160 }}
                          value={
                            siteForm.defaultShareExpiryDays === null
                              ? ''
                              : String(siteForm.defaultShareExpiryDays)
                          }
                          onChange={(e) => {
                            const v = e.target.value ? Number(e.target.value) : null;
                            setSiteForm((s) => ({ ...s, defaultShareExpiryDays: v }));
                            void saveShareDefaults(v);
                          }}
                        >
                          <MenuItem value="1">1 天</MenuItem>
                          <MenuItem value="7">7 天</MenuItem>
                          <MenuItem value="30">30 天</MenuItem>
                          <MenuItem value="">永不过期</MenuItem>
                        </TextField>
                      </Stack>
                    </CardContent>
                  </Card>

                  <Card>
                    <CardContent sx={{ p: 2.5 }}>
                      <Typography variant="subtitle1" sx={{ mb: 1.5 }}>
                        有效分享链接 ({shares.length})
                      </Typography>
                      {shares.length === 0 ? (
                        <Typography variant="body2" color="text.secondary" sx={{ py: 3, textAlign: 'center' }}>
                          暂无外链分享，可在文件列表中点击分享图标创建
                        </Typography>
                      ) : (
                        <TableContainer>
                          <Table size="small">
                            <TableHead>
                              <TableRow>
                                <TableCell>文件</TableCell>
                                <TableCell>提取码</TableCell>
                                <TableCell>下载次数</TableCell>
                                <TableCell>有效期</TableCell>
                                <TableCell align="right">操作</TableCell>
                              </TableRow>
                            </TableHead>
                            <TableBody>
                              {shares.map((sh) => {
                                const expired = Boolean(sh.expiresAt && sh.expiresAt <= Date.now());
                                return (
                                  <TableRow key={sh.token} hover>
                                    <TableCell>
                                      <Typography variant="body2" noWrap sx={{ maxWidth: 220, fontWeight: 500 }}>
                                        {sh.fileName || sh.fileId}
                                      </Typography>
                                      <Typography variant="caption" color="text.secondary">
                                        /s/{sh.token}
                                      </Typography>
                                    </TableCell>
                                    <TableCell>
                                      <Chip
                                        size="small"
                                        label={sh.hasPassword ? '需提取码' : '公开'}
                                        color={sh.hasPassword ? 'primary' : 'default'}
                                        variant="outlined"
                                        sx={{ height: 22 }}
                                      />
                                    </TableCell>
                                    <TableCell>
                                      <Typography variant="body2">
                                        {sh.downloadCount}
                                        {sh.maxDownloads ? ` / ${sh.maxDownloads}` : ''}
                                      </Typography>
                                    </TableCell>
                                    <TableCell>
                                      <Typography
                                        variant="caption"
                                        color={expired ? 'error.main' : 'text.secondary'}
                                      >
                                        {sh.expiresAt
                                          ? expired
                                            ? '已过期'
                                            : new Date(sh.expiresAt).toLocaleDateString('zh-CN')
                                          : '永久有效'}
                                      </Typography>
                                    </TableCell>
                                    <TableCell align="right">
                                      <Tooltip title={copiedToken === sh.token ? '已复制' : '复制链接'}>
                                        <IconButton size="small" onClick={() => void copyShareUrl(sh)}>
                                          {copiedToken === sh.token ? (
                                            <CheckIcon fontSize="small" color="success" />
                                          ) : (
                                            <ContentCopyIcon fontSize="small" />
                                          )}
                                        </IconButton>
                                      </Tooltip>
                                      <Tooltip title="撤销分享">
                                        <IconButton
                                          size="small"
                                          color="error"
                                          onClick={() => setRevokeTarget(sh)}
                                        >
                                          <DeleteOutlineIcon fontSize="small" />
                                        </IconButton>
                                      </Tooltip>
                                    </TableCell>
                                  </TableRow>
                                );
                              })}
                            </TableBody>
                          </Table>
                        </TableContainer>
                      )}
                    </CardContent>
                  </Card>

                  <Card>
                    <CardContent sx={{ p: 2.5 }}>
                      <Stack
                        direction={{ xs: 'column', sm: 'row' }}
                        spacing={2} sx={{ alignItems: { xs: 'flex-start', sm: 'center' }, justifyContent: 'space-between' }}
                      >
                        <Box>
                          <Typography variant="subtitle1">会话与账号安全</Typography>
                          <Typography variant="body2" color="text.secondary">
                            管理员会话采用 HttpOnly + SameSite=None HMAC-SHA256 签名 Cookie，版本号受 D1 管控
                          </Typography>
                        </Box>
                        <Button
                          variant="outlined"
                          color="error"
                          startIcon={<LogoutIcon />}
                          onClick={() => void handleRevokeAllSessions()}
                        >
                          强制全部设备下线
                        </Button>
                      </Stack>
                    </CardContent>
                  </Card>
                </Stack>
              )}
            </Box>
          </Box>
        )}
      </Stack>

      {/* Add / Edit Endpoint Dialog */}
      <Dialog open={epDialogOpen} onClose={() => setEpDialogOpen(false)} fullWidth maxWidth="xs">
        <form onSubmit={submitEndpointDialog}>
          <DialogTitle>{editingEpIdx === null ? '添加下载节点' : '编辑下载节点'}</DialogTitle>
          <DialogContent>
            <Stack spacing={2} sx={{ pt: 1 }}>
              <TextField
                label="节点名称"
                size="small"
                required
                placeholder="例如：EdgeOne 国内加速"
                value={epForm.name}
                onChange={(e) => setEpForm((f) => ({ ...f, name: e.target.value }))}
              />
              <TextField
                label="节点 ID"
                size="small"
                required
                value={epForm.id}
                onChange={(e) => setEpForm((f) => ({ ...f, id: e.target.value }))}
              />
              <TextField
                label="Base URL"
                size="small"
                required
                placeholder="https://dl-cn.example.com"
                value={epForm.baseUrl}
                onChange={(e) => setEpForm((f) => ({ ...f, baseUrl: e.target.value }))}
              />
              <Stack direction="row" spacing={1.5}>
                <TextField
                  label="优先级（越小越优先）"
                  size="small"
                  type="number"
                  fullWidth
                  value={epForm.priority}
                  onChange={(e) => setEpForm((f) => ({ ...f, priority: e.target.value }))}
                />
                <TextField
                  label="月免费配额 (GiB)"
                  size="small"
                  type="number"
                  fullWidth
                  placeholder="留空不限"
                  value={epForm.monthlyQuotaGiB}
                  onChange={(e) => setEpForm((f) => ({ ...f, monthlyQuotaGiB: e.target.value }))}
                />
              </Stack>
              <FormControlLabel
                control={
                  <Switch
                    checked={epForm.isCdn}
                    onChange={(e) => setEpForm((f) => ({ ...f, isCdn: e.target.checked }))}
                  />
                }
                label="标记为第三方 CDN 节点（达 80% 月配额自动降级）"
              />
              <FormControlLabel
                control={
                  <Switch
                    checked={epForm.enabled}
                    onChange={(e) => setEpForm((f) => ({ ...f, enabled: e.target.checked }))}
                  />
                }
                label="启用此节点"
              />
            </Stack>
          </DialogContent>
          <DialogActions sx={{ px: 3, pb: 2 }}>
            <Button onClick={() => setEpDialogOpen(false)} color="inherit">
              取消
            </Button>
            <Button type="submit" variant="contained">
              保存节点
            </Button>
          </DialogActions>
        </form>
      </Dialog>

      {/* Revoke Share Confirmation */}
      <Dialog open={Boolean(revokeTarget)} onClose={() => setRevokeTarget(null)} fullWidth maxWidth="xs">
        <DialogTitle>撤销分享链接</DialogTitle>
        <DialogContent>
          <Typography variant="body2" color="text.secondary">
            确定要撤销「{revokeTarget?.fileName || revokeTarget?.token}」的分享链接吗？撤销后该链接将立即失效。
          </Typography>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setRevokeTarget(null)} color="inherit">
            取消
          </Button>
          <Button variant="contained" color="error" onClick={() => void confirmRevokeShare()}>
            确认撤销
          </Button>
        </DialogActions>
      </Dialog>

      <Snackbar
        open={Boolean(snack)}
        autoHideDuration={2800}
        onClose={() => setSnack('')}
        message={snack}
      />
    </AppShell>
  );
}
