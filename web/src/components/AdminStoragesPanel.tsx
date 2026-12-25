import type {
  DriverId,
  DriverTypeMeta,
  StorageInstancePublic,
  StorageRouteRule,
} from '@shared/types';
import AddIcon from '@mui/icons-material/Add';
import CheckIcon from '@mui/icons-material/Check';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutlined';
import EditOutlinedIcon from '@mui/icons-material/EditOutlined';
import WarningAmberIcon2 from '@mui/icons-material/WarningAmber';
import NetworkCheckIcon from '@mui/icons-material/NetworkCheck';
import RouteIcon from '@mui/icons-material/AltRoute';
import SaveOutlinedIcon from '@mui/icons-material/SaveOutlined';
import StorageOutlinedIcon from '@mui/icons-material/StorageOutlined';
import WarningAmberIcon from '@mui/icons-material/WarningAmber';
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
import Stack from '@mui/material/Stack';
import Switch from '@mui/material/Switch';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client';
import { formatBytes } from '../download/downloader';
import { AdminUploadChoiceCard } from './AdminUploadChoiceCard';

interface Props {
  onToast: (msg: string) => void;
}

const GIB = 1024 * 1024 * 1024;

function healthChipProps(status: StorageInstancePublic['healthStatus']): {
  label: string;
  color: 'success' | 'warning' | 'error' | 'default';
} {
  switch (status) {
    case 'healthy':
      return { label: '健康', color: 'success' };
    case 'degraded':
      return { label: '降级', color: 'warning' };
    case 'unhealthy':
      return { label: '异常', color: 'error' };
    case 'full':
      return { label: '已满', color: 'error' };
    default:
      return { label: '未检测', color: 'default' };
  }
}

export function AdminStoragesPanel({ onToast }: Props) {
  const [types, setTypes] = useState<DriverTypeMeta[]>([]);
  const [instances, setInstances] = useState<StorageInstancePublic[]>([]);
  const [routes, setRoutes] = useState<StorageRouteRule[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [savingRoutes, setSavingRoutes] = useState(false);

  // Add/Edit Instance Dialog state
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<StorageInstancePublic | null>(null);
  const [selectedType, setSelectedType] = useState<DriverId>('huggingface');
  const [name, setName] = useState('');
  const [priority, setPriority] = useState('50');
  const [enabled, setEnabled] = useState(true);
  const [readOnly, setReadOnly] = useState(false);
  const [capacityGiB, setCapacityGiB] = useState('');
  const [maxFileMiB, setMaxFileMiB] = useState('');
  const [configValues, setConfigValues] = useState<Record<string, string>>({});
  const [secretModes, setSecretModes] = useState<Record<string, 'env' | 'enc' | 'keep'>>({});
  const [secretEnvNames, setSecretEnvNames] = useState<Record<string, string>>({});
  const [secretPlainValues, setSecretPlainValues] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  // Add Route Dialog state
  const [routeDialogOpen, setRouteDialogOpen] = useState(false);
  const [routeName, setRouteName] = useState('');
  const [routeMinMiB, setRouteMinMiB] = useState('');
  const [routeMaxMiB, setRouteMaxMiB] = useState('');
  const [routeMime, setRouteMime] = useState('');
  const [routeExt, setRouteExt] = useState('');
  const [routeRegion, setRouteRegion] = useState<'any' | 'cn' | 'overseas'>('any');
  const [routeTargetId, setRouteTargetId] = useState('');

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [typesRes, listRes] = await Promise.all([
        api.storages.types(),
        api.storages.list(),
      ]);
      setTypes(typesRes.types);
      setInstances(listRes.instances);
      setRoutes(listRes.routes);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载存储驱动列表失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const typeMetaMap = new Map(types.map((t) => [t.type, t]));
  const currentMeta = typeMetaMap.get(selectedType);

  const openAddDialog = (presetType?: DriverId) => {
    const t = presetType || 'huggingface';
    const meta = typeMetaMap.get(t);
    setEditing(null);
    setFieldErrors({});
    setSelectedType(t);
    setName(meta ? meta.label : '');
    setPriority('50');
    setEnabled(true);
    setReadOnly(false);
    setCapacityGiB(t === 'huggingface' ? '80' : t === 'github' || t === 'modelscope' ? '50' : '');
    setMaxFileMiB('');
    const initCfg: Record<string, string> = {};
    const initModes: Record<string, 'env' | 'enc' | 'keep'> = {};
    const initEnvs: Record<string, string> = {};
    for (const f of meta?.configSchema ?? []) {
      initCfg[f.key] = f.defaultValue !== undefined ? String(f.defaultValue) : '';
    }
    for (const s of meta?.secretFields ?? []) {
      initModes[s.field] = 'env';
      initEnvs[s.field] = s.defaultEnvName;
    }
    setConfigValues(initCfg);
    setSecretModes(initModes);
    setSecretEnvNames(initEnvs);
    setSecretPlainValues({});
    setDialogOpen(true);
  };

  const openEditDialog = (inst: StorageInstancePublic) => {
    const meta = typeMetaMap.get(inst.type);
    setEditing(inst);
    setSelectedType(inst.type);
    setName(inst.name);
    setPriority(String(inst.priority));
    setEnabled(inst.enabled);
    setReadOnly(inst.readOnly);
    setCapacityGiB(inst.capacityBytes ? String(Math.round((inst.capacityBytes / GIB) * 10) / 10) : '');
    setMaxFileMiB(inst.maxFileBytes ? String(Math.round(inst.maxFileBytes / (1024 * 1024))) : '');
    const initCfg: Record<string, string> = {};
    for (const f of meta?.configSchema ?? []) {
      const v = inst.config[f.key];
      initCfg[f.key] = v !== undefined && v !== null ? String(v) : '';
    }
    const initModes: Record<string, 'env' | 'enc' | 'keep'> = {};
    const initEnvs: Record<string, string> = {};
    for (const s of meta?.secretFields ?? []) {
      const st = inst.secretStatus[s.field];
      initModes[s.field] = st?.configured ? 'keep' : 'env';
      initEnvs[s.field] = st?.envName || s.defaultEnvName;
    }
    setConfigValues(initCfg);
    setSecretModes(initModes);
    setSecretEnvNames(initEnvs);
    setSecretPlainValues({});
    setDialogOpen(true);
  };

  const handleTypeChange = (nextType: DriverId) => {
    setSelectedType(nextType);
    const meta = typeMetaMap.get(nextType);
    if (!editing && meta) {
      setName(meta.label);
      const initCfg: Record<string, string> = {};
      const initModes: Record<string, 'env' | 'enc' | 'keep'> = {};
      const initEnvs: Record<string, string> = {};
      for (const f of meta.configSchema) {
        initCfg[f.key] = f.defaultValue !== undefined ? String(f.defaultValue) : '';
      }
      for (const s of meta.secretFields) {
        initModes[s.field] = 'env';
        initEnvs[s.field] = s.defaultEnvName;
      }
      setConfigValues(initCfg);
      setSecretModes(initModes);
      setSecretEnvNames(initEnvs);
      setSecretPlainValues({});
    }
  };

  const handleSaveInstance = async () => {
    const errs: Record<string, string> = {};
    if (!name.trim()) {
      errs._name = '实例名称不能为空';
    }
    const meta = typeMetaMap.get(selectedType);
    const cfg: Record<string, unknown> = {};
    for (const f of meta?.configSchema ?? []) {
      const raw = (configValues[f.key] ?? '').trim();
      if (f.required && !raw) {
        errs[f.key] = `${f.label}不能为空`;
      } else if (raw !== '') {
        cfg[f.key] = f.type === 'number' ? Number(raw) : raw;
      }
    }
    if (Object.keys(errs).length > 0) {
      setFieldErrors(errs);
      onToast(Object.values(errs)[0] || '请检查必填项');
      return;
    }
    setFieldErrors({});
    setSubmitting(true);
    try {

      const secretsPayload: Record<string, { mode: 'env' | 'enc' | 'keep'; envName?: string; value?: string }> = {};
      for (const s of meta?.secretFields ?? []) {
        const mode = secretModes[s.field] || 'env';
        if (mode === 'keep') {
          secretsPayload[s.field] = { mode: 'keep' };
        } else if (mode === 'env') {
          secretsPayload[s.field] = {
            mode: 'env',
            envName: (secretEnvNames[s.field] || s.defaultEnvName).trim(),
          };
        } else {
          const val = (secretPlainValues[s.field] || '').trim();
          if (val) {
            secretsPayload[s.field] = { mode: 'enc', value: val };
          }
        }
      }

      const capBytes = capacityGiB.trim() ? Math.round(Number(capacityGiB) * GIB) : null;
      const maxFileBytes = maxFileMiB.trim() ? Math.round(Number(maxFileMiB) * 1024 * 1024) : null;

      if (editing) {
        await api.storages.update(editing.id, {
          name: name.trim(),
          enabled,
          readOnly,
          priority: Number(priority) || 100,
          config: cfg,
          secrets: secretsPayload,
          capacityBytes: capBytes,
          maxFileBytes,
        });
        onToast('存储驱动实例已更新');
      } else {
        await api.storages.create({
          type: selectedType,
          name: name.trim(),
          enabled,
          readOnly,
          priority: Number(priority) || 100,
          config: cfg,
          secrets: secretsPayload,
          capacityBytes: capBytes,
          maxFileBytes,
        });
        onToast('存储驱动实例已创建');
      }
      setDialogOpen(false);
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handleTest = async (id: string) => {
    setTestingId(id);
    try {
      const res = await api.storages.test(id);
      onToast(res.health.ok ? `连接成功（${res.health.latencyMs} ms）：${res.health.message || ''}` : `检测失败：${res.health.message || ''}`);
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '测试连接失败');
    } finally {
      setTestingId(null);
    }
  };

  const handleToggle = async (inst: StorageInstancePublic, field: 'enabled' | 'readOnly') => {
    try {
      await api.storages.update(inst.id, { [field]: !inst[field] });
      onToast('状态已更新');
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '更新失败');
    }
  };

  const handleDelete = async (inst: StorageInstancePublic) => {
    try {
      await api.storages.remove(inst.id);
      onToast(`已删除存储实例「${inst.name}」`);
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '删除失败');
    }
  };

  const handleAddRoute = async () => {
    if (!routeTargetId) {
      onToast('请选择目标存储实例');
      return;
    }
    const nextRules = [
      ...routes.map((r) => ({
        id: r.id,
        name: r.name,
        enabled: r.enabled,
        match: r.match,
        targetInstanceIds: r.targetInstanceIds,
      })),
      {
        name: routeName.trim() || undefined,
        enabled: true,
        match: {
          ...(routeMinMiB.trim() ? { minSize: Math.round(Number(routeMinMiB) * 1024 * 1024) } : {}),
          ...(routeMaxMiB.trim() ? { maxSize: Math.round(Number(routeMaxMiB) * 1024 * 1024) } : {}),
          ...(routeMime.trim() ? { mimePrefix: routeMime.split(',').map((s) => s.trim()).filter(Boolean) } : {}),
          ...(routeExt.trim() ? { ext: routeExt.split(',').map((s) => s.trim()).filter(Boolean) } : {}),
          ...(routeRegion !== 'any' ? { region: routeRegion } : {}),
        },
        targetInstanceIds: [routeTargetId],
      },
    ];
    setSavingRoutes(true);
    try {
      const saved = await api.storages.saveRoutes(nextRules);
      setRoutes(saved.routes);
      setRouteDialogOpen(false);
      setRouteName('');
      setRouteMinMiB('');
      setRouteMaxMiB('');
      setRouteMime('');
      setRouteExt('');
      setRouteRegion('any');
      onToast('路由规则已保存');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '保存路由规则失败');
    } finally {
      setSavingRoutes(false);
    }
  };

  const handleDeleteRoute = async (routeId: string) => {
    setSavingRoutes(true);
    try {
      const nextRules = routes
        .filter((r) => r.id !== routeId)
        .map((r) => ({
          id: r.id,
          name: r.name,
          enabled: r.enabled,
          match: r.match,
          targetInstanceIds: r.targetInstanceIds,
        }));
      const saved = await api.storages.saveRoutes(nextRules);
      setRoutes(saved.routes);
      onToast('路由规则已删除');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '删除失败');
    } finally {
      setSavingRoutes(false);
    }
  };

  if (loading) {
    return (
      <Box sx={{ py: 6, textAlign: 'center' }}>
        <CircularProgress size={28} />
      </Box>
    );
  }

  return (
    <Stack spacing={2.5}>
      {error && <Alert severity="error">{error}</Alert>}

      <Alert severity="info" icon={<StorageOutlinedIcon />}>
        OpenDrive 采用可插拔存储驱动器架构。<strong>Cloudflare R2 + Telegram</strong> 为主力存储；GitHub Release、Hugging Face、ModelScope 与飞书云空间均为<strong>可用但限量</strong>的补充驱动，默认不会自动接管写入，按优先级或下方路由规则分流。
      </Alert>

      {/* Instances Header */}
      <Stack direction="row" sx={{ justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 1 }}>
        <Typography variant="h6" sx={{ fontWeight: 700 }}>
          已配置的存储驱动实例（{instances.length}）
        </Typography>
        <Button
          variant="contained"
          startIcon={<AddIcon />}
          onClick={() => openAddDialog('huggingface')}
        >
          新增存储驱动
        </Button>
      </Stack>

      {/* Instance Cards */}
      <Stack spacing={1.75}>
        {instances.map((inst) => {
          const meta = typeMetaMap.get(inst.type);
          const hc = healthChipProps(inst.healthStatus);
          const pct =
            inst.capacityBytes && inst.capacityBytes > 0
              ? Math.min(100, Math.round((inst.usedBytes / inst.capacityBytes) * 100))
              : null;

          return (
            <Card key={inst.id} variant="outlined">
              <CardContent sx={{ p: 2 }}>
                <Stack direction={{ xs: 'column', sm: 'row' }} sx={{ justifyContent: "space-between", gap: 1.5 }}>
                  <Box sx={{ minWidth: 0, flex: 1 }}>
                    <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: "center", flexWrap: "wrap" }}>
                      <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
                        {inst.name}
                      </Typography>
                      <Chip size="small" label={meta?.label || inst.type} variant="outlined" />
                      <Chip size="small" label={hc.label} color={hc.color} />
                      {meta && (
                        <Chip
                          size="small"
                          label={meta.riskVerdict}
                          color={meta.riskVerdict === '主力推荐' ? 'primary' : 'warning'}
                          variant="outlined"
                        />
                      )}
                      {meta?.chinaFriendly && <Chip size="small" label="国内友好" color="success" variant="outlined" />}
                      {!inst.enabled && <Chip size="small" label="已停用" />}
                      {inst.readOnly && <Chip size="small" label="只读" color="warning" />}
                    </Stack>

                    <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.75 }}>
                      ID: {inst.id} · 优先级: {inst.priority} · 文件数: {inst.fileCount} · 已用: {formatBytes(inst.usedBytes)}
                      {inst.capacityBytes ? ` / 软上限 ${formatBytes(inst.capacityBytes)}` : ''}
                    </Typography>

                    {inst.healthMessage && (
                      <Typography
                        variant="caption"
                        color={inst.healthStatus === 'unhealthy' || inst.healthStatus === 'full' ? 'error.main' : 'text.secondary'}
                        sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mt: 0.5 }}
                      >
                        {inst.healthStatus === 'healthy' ? (
                          <CheckIcon sx={{ fontSize: 14 }} />
                        ) : (
                          <WarningAmberIcon2 sx={{ fontSize: 14 }} />
                        )}
                        {inst.healthMessage}
                      </Typography>
                    )}

                    {pct !== null && (
                      <LinearProgress
                        variant="determinate"
                        value={pct}
                        color={pct >= 90 ? 'error' : pct >= 75 ? 'warning' : 'primary'}
                        sx={{ mt: 1, height: 6, borderRadius: 3 }}
                      />
                    )}

                    {/* Secret configuration badges (never echoes values) */}
                    {Object.keys(inst.secretStatus).length > 0 && (
                      <Stack direction="row" spacing={0.75} useFlexGap sx={{ mt: 1, flexWrap: "wrap" }}>
                        {Object.entries(inst.secretStatus).map(([field, st]) => (
                          <Chip
                            key={field}
                            size="small"
                            variant="outlined"
                            color={st.configured ? 'success' : 'warning'}
                            label={
                              st.configured
                                ? `${field}: ${st.source === 'env' ? `环境变量 ${st.envName}` : st.source === 'enc' ? '已加密存储' : '绑定'}`
                                : `${field}: 未配置`
                            }
                          />
                        ))}
                      </Stack>
                    )}
                  </Box>

                  <Stack direction="row" spacing={0.5} sx={{ alignItems: "flex-start", flexShrink: 0 }}>
                    <Tooltip title="测试连接与健康检查">
                      <Button
                        size="small"
                        variant="outlined"
                        startIcon={testingId === inst.id ? <CircularProgress size={14} /> : <NetworkCheckIcon />}
                        disabled={testingId === inst.id}
                        onClick={() => void handleTest(inst.id)}
                      >
                        测试
                      </Button>
                    </Tooltip>
                    <Tooltip title={inst.enabled ? '点击停用' : '点击启用'}>
                      <Switch
                        size="small"
                        checked={inst.enabled}
                        onChange={() => void handleToggle(inst, 'enabled')}
                      />
                    </Tooltip>
                    <Tooltip title="编辑配置">
                      <IconButton size="small" onClick={() => openEditDialog(inst)}>
                        <EditOutlinedIcon fontSize="small" />
                      </IconButton>
                    </Tooltip>
                    {!inst.isBuiltin && (
                      <Tooltip title="删除实例（需先清空文件）">
                        <IconButton size="small" color="error" onClick={() => void handleDelete(inst)}>
                          <DeleteOutlineIcon fontSize="small" />
                        </IconButton>
                      </Tooltip>
                    )}
                  </Stack>
                </Stack>
              </CardContent>
            </Card>
          );
        })}
      </Stack>

      <Divider />

      <AdminUploadChoiceCard onToast={onToast} refreshKey={routes.length + instances.length} />

      <Divider />

      {/* Routing Rules Section */}
      <Stack direction="row" sx={{ justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 1 }}>
        <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
          <RouteIcon color="primary" />
          <Typography variant="h6" sx={{ fontWeight: 700 }}>
            自动上传路由规则（{routes.length}）
          </Typography>
        </Stack>
        <Button
          variant="outlined"
          startIcon={<AddIcon />}
          disabled={savingRoutes}
          onClick={() => {
            setRouteTargetId(instances[0]?.id || '');
            setRouteDialogOpen(true);
          }}
        >
          新增路由规则
        </Button>
      </Stack>

      {routes.length === 0 ? (
        <Alert severity="info">
          尚未配置自定义路由规则。当前自动上传将按实例优先级顺序分配（默认：Cloudflare R2 未达软上限 → R2，否则 → Telegram）。
        </Alert>
      ) : (
        <Stack spacing={1}>
          {routes.map((r, idx) => (
            <Card key={r.id} variant="outlined">
              <CardContent sx={{ py: 1.25, px: 2, '&:last-child': { pb: 1.25 } }}>
                <Stack direction="row" sx={{ justifyContent: "space-between", alignItems: "center", gap: 1 }}>
                  <Box>
                    <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
                      #{idx + 1} {r.name || '路由规则'}
                    </Typography>
                    <Typography variant="caption" color="text.secondary">
                      条件：
                      {r.match.minSize ? ` ≥ ${formatBytes(r.match.minSize)}` : ''}
                      {r.match.maxSize ? ` ≤ ${formatBytes(r.match.maxSize)}` : ''}
                      {r.match.mimePrefix?.length ? ` · MIME: ${r.match.mimePrefix.join(',')}` : ''}
                      {r.match.ext?.length ? ` · 扩展名: ${r.match.ext.join(',')}` : ''}
                      {r.match.region && r.match.region !== 'any' ? ` · 地区: ${r.match.region === 'cn' ? '中国大陆' : '海外'}` : ''}
                      {!r.match.minSize && !r.match.maxSize && !r.match.mimePrefix?.length && !r.match.ext?.length && (!r.match.region || r.match.region === 'any') ? ' 匹配所有文件' : ''}
                      {' → 目标：'}
                      {r.targetInstanceIds
                        .map((tid) => instances.find((i) => i.id === tid)?.name || tid)
                        .join(' → ')}
                    </Typography>
                  </Box>
                  <IconButton
                    size="small"
                    color="error"
                    disabled={savingRoutes}
                    onClick={() => void handleDeleteRoute(r.id)}
                  >
                    <DeleteOutlineIcon fontSize="small" />
                  </IconButton>
                </Stack>
              </CardContent>
            </Card>
          ))}
        </Stack>
      )}

      {/* Add / Edit Instance Dialog */}
      <Dialog open={dialogOpen} onClose={() => setDialogOpen(false)} maxWidth="sm" fullWidth>
        <DialogTitle>{editing ? `编辑存储驱动：${editing.name}` : '新增存储驱动实例'}</DialogTitle>
        <DialogContent dividers>
          <Stack spacing={2} sx={{ pt: 0.5 }}>
            {!editing && (
              <TextField
                select
                label="驱动类型"
                value={selectedType}
                onChange={(e) => handleTypeChange(e.target.value as DriverId)}
                fullWidth
                size="small"
              >
                {types
                  .filter((t) => t.type !== 'r2' && t.type !== 'local')
                  .map((t) => (
                    <MenuItem key={t.type} value={t.type}>
                      {t.label}（{t.riskVerdict}）
                    </MenuItem>
                  ))}
              </TextField>
            )}

            {currentMeta && (
              <Alert
                severity={currentMeta.riskVerdict === '主力推荐' ? 'info' : 'warning'}
                icon={currentMeta.riskVerdict === '主力推荐' ? <StorageOutlinedIcon /> : <WarningAmberIcon />}
              >
                <Typography variant="body2" sx={{ fontWeight: 600 }}>
                  {currentMeta.riskVerdict} · {currentMeta.safeLimitHint}
                </Typography>
                <Typography variant="caption" sx={{ display: 'block', mt: 0.5 }}>
                  {currentMeta.riskNote}
                </Typography>
              </Alert>
            )}

            {selectedType === 'github' && (
              <Alert severity="warning" variant="outlined">
                <Typography variant="body2" sx={{ fontWeight: 600 }}>
                  GitHub 服务条款（ToS / Acceptable Use）风险提示
                </Typography>
                <Typography variant="caption" sx={{ display: 'block', mt: 0.5 }}>
                  GitHub 官方条款禁止将 GitHub Releases 用作通用网盘或大流量图床/分发仓库；请务必使用私有仓库、限制写入配额与频率，仅用于个人低频归档备份，避免触发账号风控或封禁。
                </Typography>
              </Alert>
            )}

            <TextField
              label="实例名称"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (fieldErrors._name) setFieldErrors((p) => ({ ...p, _name: '' }));
              }}
              error={Boolean(fieldErrors._name)}
              helperText={fieldErrors._name || undefined}
              fullWidth
              size="small"
              required
            />

            <Stack direction="row" spacing={1.5}>
              <TextField
                label="优先级（越小越优先）"
                type="number"
                value={priority}
                onChange={(e) => setPriority(e.target.value)}
                size="small"
                fullWidth
              />
              <TextField
                label="软容量上限（GiB，可选）"
                type="number"
                value={capacityGiB}
                onChange={(e) => setCapacityGiB(e.target.value)}
                size="small"
                fullWidth
              />
              <TextField
                label="单文件上限（MiB，可选）"
                type="number"
                value={maxFileMiB}
                onChange={(e) => setMaxFileMiB(e.target.value)}
                size="small"
                fullWidth
              />
            </Stack>

            <Stack direction="row" spacing={2}>
              <FormControlLabel
                control={<Switch checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />}
                label="启用实例"
              />
              <FormControlLabel
                control={<Switch checked={readOnly} onChange={(e) => setReadOnly(e.target.checked)} />}
                label="只读（允许下载，禁止新写入）"
              />
            </Stack>

            {/* Dynamic config fields */}
            {(currentMeta?.configSchema ?? []).map((field) => (
              <TextField
                key={field.key}
                label={field.label}
                type={field.type === 'number' ? 'number' : 'text'}
                required={field.required}
                placeholder={field.placeholder}
                error={Boolean(fieldErrors[field.key])}
                helperText={fieldErrors[field.key] || field.helpText}
                value={configValues[field.key] ?? ''}
                onChange={(e) => {
                  setConfigValues((prev) => ({ ...prev, [field.key]: e.target.value }));
                  if (fieldErrors[field.key]) setFieldErrors((p) => ({ ...p, [field.key]: '' }));
                }}
                fullWidth
                size="small"
              />
            ))}

            {/* Dynamic secret fields */}
            {(currentMeta?.secretFields ?? []).length > 0 && (
              <>
                <Divider />
                <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
                  凭据配置（永不明文存储或回显）
                </Typography>
                {(currentMeta?.secretFields ?? []).map((spec) => {
                  const mode = secretModes[spec.field] || 'env';
                  return (
                    <Box key={spec.field} sx={{ p: 1.5, border: '1px solid', borderColor: 'divider', borderRadius: 1.5 }}>
                      <Typography variant="body2" sx={{ fontWeight: 600, mb: 1 }}>
                        {spec.label}
                      </Typography>
                      <TextField
                        select
                        label="凭据来源"
                        size="small"
                        fullWidth
                        value={mode}
                        onChange={(e) =>
                          setSecretModes((prev) => ({
                            ...prev,
                            [spec.field]: e.target.value as 'env' | 'enc' | 'keep',
                          }))
                        }
                        sx={{ mb: 1 }}
                      >
                        {editing && <MenuItem value="keep">保持当前凭据不变</MenuItem>}
                        <MenuItem value="env">引用环境变量 / Cloudflare Secret（推荐）</MenuItem>
                        <MenuItem value="enc">录入并 AES-256-GCM 加密存入数据库</MenuItem>
                      </TextField>
                      {mode === 'env' && (
                        <TextField
                          label="环境变量名"
                          size="small"
                          fullWidth
                          value={secretEnvNames[spec.field] ?? spec.defaultEnvName}
                          onChange={(e) =>
                            setSecretEnvNames((prev) => ({ ...prev, [spec.field]: e.target.value }))
                          }
                          helperText={`使用 wrangler secret put ${spec.defaultEnvName} 或自部署 .env 注入`}
                        />
                      )}
                      {mode === 'enc' && (
                        <TextField
                          label="输入凭据值（提交后立即加密）"
                          type="password"
                          size="small"
                          fullWidth
                          value={secretPlainValues[spec.field] ?? ''}
                          onChange={(e) =>
                            setSecretPlainValues((prev) => ({ ...prev, [spec.field]: e.target.value }))
                          }
                          helperText="密钥由 SESSION_SECRET 派生；若轮换 SESSION_SECRET 需重新录入"
                        />
                      )}
                    </Box>
                  );
                })}
              </>
            )}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setDialogOpen(false)}>取消</Button>
          <Button
            variant="contained"
            startIcon={<SaveOutlinedIcon />}
            disabled={submitting}
            onClick={() => void handleSaveInstance()}
          >
            保存
          </Button>
        </DialogActions>
      </Dialog>

      {/* Add Route Dialog */}
      <Dialog open={routeDialogOpen} onClose={() => setRouteDialogOpen(false)} maxWidth="xs" fullWidth>
        <DialogTitle>新增上传路由规则</DialogTitle>
        <DialogContent dividers>
          <Stack spacing={1.75} sx={{ pt: 0.5 }}>
            <TextField
              label="规则名称"
              size="small"
              fullWidth
              placeholder="例如：国内大文件走魔搭"
              value={routeName}
              onChange={(e) => setRouteName(e.target.value)}
            />
            <Stack direction="row" spacing={1}>
              <TextField
                label="最小大小 (MiB)"
                type="number"
                size="small"
                fullWidth
                value={routeMinMiB}
                onChange={(e) => setRouteMinMiB(e.target.value)}
              />
              <TextField
                label="最大大小 (MiB)"
                type="number"
                size="small"
                fullWidth
                value={routeMaxMiB}
                onChange={(e) => setRouteMaxMiB(e.target.value)}
              />
            </Stack>
            <TextField
              label="MIME 前缀（逗号分隔，可选）"
              size="small"
              fullWidth
              placeholder="video/, image/"
              value={routeMime}
              onChange={(e) => setRouteMime(e.target.value)}
            />
            <TextField
              label="文件扩展名（逗号分隔，可选）"
              size="small"
              fullWidth
              placeholder=".iso, .zip, .mp4"
              value={routeExt}
              onChange={(e) => setRouteExt(e.target.value)}
            />
            <TextField
              select
              label="访问地区（可选）"
              size="small"
              fullWidth
              value={routeRegion}
              onChange={(e) => setRouteRegion(e.target.value as 'any' | 'cn' | 'overseas')}
            >
              <MenuItem value="any">不限地区</MenuItem>
              <MenuItem value="cn">中国大陆（CN）</MenuItem>
              <MenuItem value="overseas">海外地区</MenuItem>
            </TextField>
            <TextField
              select
              label="目标存储实例"
              size="small"
              fullWidth
              value={routeTargetId}
              onChange={(e) => setRouteTargetId(e.target.value)}
            >
              {instances.map((i) => (
                <MenuItem key={i.id} value={i.id}>
                  {i.name}（{i.id}）
                </MenuItem>
              ))}
            </TextField>
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setRouteDialogOpen(false)}>取消</Button>
          <Button variant="contained" disabled={savingRoutes} onClick={() => void handleAddRoute()}>
            保存规则
          </Button>
        </DialogActions>
      </Dialog>
    </Stack>
  );
}
