import AddIcon from '@mui/icons-material/Add';
import BoltOutlinedIcon from '@mui/icons-material/BoltOutlined';
import CheckCircleOutlineIcon from '@mui/icons-material/CheckCircleOutlined';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutlined';
import EditOutlinedIcon from '@mui/icons-material/EditOutlined';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import KeyOutlinedIcon from '@mui/icons-material/KeyOutlined';
import LinkOutlinedIcon from '@mui/icons-material/LinkOutlined';
import SpeedIcon from '@mui/icons-material/Speed';
import Accordion from '@mui/material/Accordion';
import AccordionDetails from '@mui/material/AccordionDetails';
import AccordionSummary from '@mui/material/AccordionSummary';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Chip from '@mui/material/Chip';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import Divider from '@mui/material/Divider';
import FormControl from '@mui/material/FormControl';
import FormControlLabel from '@mui/material/FormControlLabel';
import FormHelperText from '@mui/material/FormHelperText';
import IconButton from '@mui/material/IconButton';
import InputLabel from '@mui/material/InputLabel';
import MenuItem from '@mui/material/MenuItem';
import Select from '@mui/material/Select';
import Stack from '@mui/material/Stack';
import Switch from '@mui/material/Switch';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import type {
  CdnAuthType,
  CdnPreheatItemResult,
  CdnTestUrlResponse,
  DownloadEndpoint,
  DownloadEndpointCdnConfig,
  DownloadEndpointSecretsInput,
  DownloadEndpointType,
} from '@shared/types';
import { useState } from 'react';
import { api, probeSingleEndpoint, type ProbedEndpoint } from '../api/client';

interface Props {
  endpoints: DownloadEndpoint[];
  saving: boolean;
  onSaveEndpoints: (list: DownloadEndpoint[]) => Promise<void>;
  onNotify: (msg: string) => void;
}

const ENDPOINT_TYPE_LABELS: Record<DownloadEndpointType, string> = {
  direct: 'Cloudflare / 直连',
  esa: '阿里云 ESA',
  edgeone: '腾讯云 EdgeOne',
  'cdn-custom': '通用 CDN',
};

const ENDPOINT_TYPE_SHORT: Record<DownloadEndpointType, string> = {
  direct: '直连',
  esa: 'ESA',
  edgeone: 'EdgeOne',
  'cdn-custom': 'CDN',
};

function isCdnType(type?: DownloadEndpointType): boolean {
  return type === 'esa' || type === 'edgeone' || type === 'cdn-custom';
}

function generateRandomSecret(len = 32): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const arr = new Uint8Array(len);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => chars[b % chars.length]).join('');
}

interface EndpointFormState {
  id: string;
  name: string;
  type: DownloadEndpointType;
  baseUrl: string;
  priority: string;
  monthlyQuotaGb: string;
  enabled: boolean;
  // CDN config
  cachePathPrefix: string;
  authType: CdnAuthType;
  authParam: string;
  timeParam: string;
  timestampFormat: 'dec' | 'hex' | 'unix' | 'yyyyMMddHHmm';
  authTtlSec: string;
  cacheTtlDays: string;
  originAuthHeader: string;
  zoneId: string;
  apiEndpoint: string;
  autoPreheat: boolean;
  autoPreheatMaxMb: string;
  autoPurgeOnDelete: boolean;
  // Write-only secrets (blank = unchanged when editing)
  authKey: string;
  authKeyBackup: string;
  originAuthSecret: string;
  apiAccessKeyId: string;
  apiAccessKeySecret: string;
}

const EMPTY_FORM: EndpointFormState = {
  id: '',
  name: '',
  type: 'direct',
  baseUrl: '',
  priority: '10',
  monthlyQuotaGb: '',
  enabled: true,
  cachePathPrefix: '/c',
  authType: 'A',
  authParam: 'sign',
  timeParam: 't',
  timestampFormat: 'dec',
  authTtlSec: '1800',
  cacheTtlDays: '30',
  originAuthHeader: 'X-OpenDrive-Origin-Auth',
  zoneId: '',
  apiEndpoint: '',
  autoPreheat: false,
  autoPreheatMaxMb: '500',
  autoPurgeOnDelete: true,
  authKey: '',
  authKeyBackup: '',
  originAuthSecret: '',
  apiAccessKeyId: '',
  apiAccessKeySecret: '',
};

export function AdminEndpointsPanel({
  endpoints,
  saving,
  onSaveEndpoints,
  onNotify,
}: Props) {
  const [probingAll, setProbingAll] = useState(false);
  const [probeMap, setProbeMap] = useState<Record<string, ProbedEndpoint>>({});
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingIdx, setEditingIdx] = useState<number | null>(null);
  const [form, setForm] = useState<EndpointFormState>(EMPTY_FORM);
  const [formError, setFormError] = useState('');

  // Test URL & Test Preheat states
  const [testUrlResult, setTestUrlResult] = useState<CdnTestUrlResponse | null>(null);
  const [testingUrlId, setTestingUrlId] = useState<string | null>(null);
  const [testingPreheatId, setTestingPreheatId] = useState<string | null>(null);
  const [preheatResult, setPreheatResult] = useState<CdnPreheatItemResult | null>(null);

  const editingEndpoint = editingIdx !== null ? endpoints[editingIdx] : null;

  const probeAllEndpoints = async () => {
    setProbingAll(true);
    try {
      const results = await Promise.all(endpoints.map(probeSingleEndpoint));
      const next: Record<string, ProbedEndpoint> = {};
      for (const r of results) next[r.id] = r;
      setProbeMap(next);
    } finally {
      setProbingAll(false);
    }
  };

  const openAdd = () => {
    setEditingIdx(null);
    setFormError('');
    setForm({
      ...EMPTY_FORM,
      id: `dl-node-${endpoints.length + 1}`,
      priority: String(Math.max(10, endpoints.length * 10 + 10)),
    });
    setDialogOpen(true);
  };

  const openEdit = (idx: number) => {
    const ep = endpoints[idx]!;
    const epType: DownloadEndpointType = ep.type || 'direct';
    const cfg = ep.cdnConfig ?? {};
    setEditingIdx(idx);
    setFormError('');
    setForm({
      id: ep.id,
      name: ep.name,
      type: epType,
      baseUrl: ep.baseUrl,
      priority: String(ep.priority),
      monthlyQuotaGb:
        ep.monthlyQuotaBytes !== null ? String(Math.round(ep.monthlyQuotaBytes / 1024 ** 3)) : '',
      enabled: ep.enabled,
      cachePathPrefix: cfg.cachePathPrefix || '/c',
      authType: cfg.authType || 'A',
      authParam: cfg.authParam || (epType === 'edgeone' ? 'sign' : 'auth_key'),
      timeParam: cfg.timeParam || 't',
      timestampFormat: cfg.timestampFormat || (epType === 'esa' ? 'unix' : 'dec'),
      authTtlSec: String(cfg.authTtlSec ?? 1800),
      cacheTtlDays: String(Math.max(1, Math.round((cfg.cacheTtlSec ?? 30 * 86400) / 86400))),
      originAuthHeader: cfg.originAuthHeader || 'X-OpenDrive-Origin-Auth',
      zoneId: cfg.zoneId || '',
      apiEndpoint: cfg.apiEndpoint || '',
      autoPreheat: Boolean(cfg.autoPreheat),
      autoPreheatMaxMb: String(Math.round((cfg.autoPreheatMaxBytes ?? 500 * 1024 * 1024) / (1024 * 1024))),
      autoPurgeOnDelete: cfg.autoPurgeOnDelete !== false,
      authKey: '',
      authKeyBackup: '',
      originAuthSecret: '',
      apiAccessKeyId: '',
      apiAccessKeySecret: '',
    });
    setDialogOpen(true);
  };

  const handleTypeChange = (nextType: DownloadEndpointType) => {
    setForm((prev) => ({
      ...prev,
      type: nextType,
      authType: nextType === 'esa' && prev.authType === 'D' ? 'A' : prev.authType,
      authParam: nextType === 'edgeone' ? 'sign' : 'auth_key',
      timestampFormat: nextType === 'esa' ? 'unix' : 'dec',
      apiEndpoint:
        nextType === 'edgeone'
          ? 'teo.tencentcloudapi.com'
          : nextType === 'esa'
            ? 'esa.cn-hangzhou.aliyuncs.com'
            : '',
    }));
  };

  const submitForm = async () => {
    setFormError('');
    const id = form.id.trim();
    const name = form.name.trim();
    const baseUrl = form.baseUrl.trim().replace(/\/+$/, '');
    if (!id || !name || !baseUrl) {
      setFormError('请填写节点 ID、名称与访问域名');
      return;
    }
    try {
      const u = new URL(baseUrl);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') {
        setFormError('域名必须以 https:// 或 http:// 开头');
        return;
      }
    } catch {
      setFormError('访问域名格式无效，请填写完整 URL（如 https://cdn.example.com）');
      return;
    }

    const monthlyQuotaGbNum = Number(form.monthlyQuotaGb);
    const cdnMode = isCdnType(form.type);

    let cdnConfig: DownloadEndpointCdnConfig | undefined;
    let secrets: DownloadEndpointSecretsInput | undefined;

    if (cdnMode) {
      const ttlDays = Math.max(1, Math.min(365, Number(form.cacheTtlDays) || 30));
      const authTtl = Math.max(30, Math.min(86400 * 7, Number(form.authTtlSec) || 1800));
      const maxMb = Math.max(1, Math.min(10240, Number(form.autoPreheatMaxMb) || 500));

      cdnConfig = {
        cachePathPrefix: form.cachePathPrefix.trim() || '/c',
        authType: form.authType,
        authParam: form.authParam.trim() || (form.type === 'edgeone' ? 'sign' : 'auth_key'),
        timeParam: form.timeParam.trim() || 't',
        timestampFormat: form.timestampFormat,
        authTtlSec: authTtl,
        cacheTtlSec: ttlDays * 86400,
        originAuthHeader: form.originAuthHeader.trim() || 'X-OpenDrive-Origin-Auth',
        ...(form.zoneId.trim() ? { zoneId: form.zoneId.trim() } : {}),
        ...(form.apiEndpoint.trim() ? { apiEndpoint: form.apiEndpoint.trim() } : {}),
        autoPreheat: form.autoPreheat,
        autoPreheatMaxBytes: maxMb * 1024 * 1024,
        autoPurgeOnDelete: form.autoPurgeOnDelete,
      };

      const sec: DownloadEndpointSecretsInput = {};
      if (form.authKey.trim()) sec.authKey = form.authKey.trim();
      if (form.authKeyBackup.trim()) sec.authKeyBackup = form.authKeyBackup.trim();
      if (form.originAuthSecret.trim()) sec.originAuthSecret = form.originAuthSecret.trim();
      if (form.apiAccessKeyId.trim()) sec.apiAccessKeyId = form.apiAccessKeyId.trim();
      if (form.apiAccessKeySecret.trim()) sec.apiAccessKeySecret = form.apiAccessKeySecret.trim();
      if (Object.keys(sec).length > 0) {
        secrets = sec;
      }
    }

    const nextEp: DownloadEndpoint = {
      id,
      name,
      type: form.type,
      baseUrl,
      priority: Number(form.priority) || 100,
      monthlyQuotaBytes:
        form.monthlyQuotaGb.trim() && Number.isFinite(monthlyQuotaGbNum) && monthlyQuotaGbNum > 0
          ? Math.round(monthlyQuotaGbNum * 1024 ** 3)
          : null,
      isCdn: cdnMode,
      enabled: form.enabled,
      ...(cdnConfig ? { cdnConfig } : {}),
      ...(secrets ? { secrets } : {}),
    };

    const nextList =
      editingIdx === null
        ? [...endpoints, nextEp]
        : endpoints.map((item, i) => (i === editingIdx ? nextEp : item));

    await onSaveEndpoints(nextList);
    setDialogOpen(false);
  };

  const setAsDefault = async (idx: number) => {
    const nextList = endpoints.map((ep, i) => ({
      ...ep,
      priority: i === idx ? 1 : Math.max(10, (i + 1) * 10),
    }));
    await onSaveEndpoints(nextList);
  };

  const toggleEnabled = async (idx: number) => {
    const nextList = endpoints.map((ep, i) =>
      i === idx ? { ...ep, enabled: !ep.enabled } : ep
    );
    await onSaveEndpoints(nextList);
  };

  const deleteEndpoint = async (idx: number) => {
    if (endpoints.length <= 1) return;
    const nextList = endpoints.filter((_ep, i) => i !== idx);
    await onSaveEndpoints(nextList);
  };

  const handleTestUrl = async (ep: DownloadEndpoint) => {
    setTestingUrlId(ep.id);
    setTestUrlResult(null);
    try {
      const res = await api.admin.testEndpointUrl(ep.id);
      setTestUrlResult(res);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '生成测试链接失败');
    } finally {
      setTestingUrlId(null);
    }
  };

  const handleTestPreheat = async (ep: DownloadEndpoint) => {
    setTestingPreheatId(ep.id);
    setPreheatResult(null);
    try {
      const res = await api.admin.testEndpointPreheat(ep.id);
      setPreheatResult(res);
      onNotify(res.ok ? `预热任务已提交（任务 ID: ${res.taskId || 'OK'}）` : `预热失败：${res.errorMessage || res.errorCode}`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '测试预热失败');
    } finally {
      setTestingPreheatId(null);
    }
  };

  const copyText = (text: string, label: string) => {
    void navigator.clipboard.writeText(text).then(() => onNotify(`已复制${label}`));
  };

  const availableAuthTypes: CdnAuthType[] =
    form.type === 'edgeone'
      ? ['A', 'B', 'C', 'D', 'none']
      : form.type === 'esa'
        ? ['A', 'B', 'C', 'none']
        : ['A', 'D', 'none'];

  return (
    <Stack spacing={2}>
      <Stack
        direction="row"
        sx={{ gap: 1, alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}
      >
        <Box>
          <Typography variant="h6">下载加速节点</Typography>
          <Typography variant="body2" color="text.secondary">
            支持默认 Cloudflare 节点以及阿里云 ESA、腾讯云 EdgeOne 国内加速节点（优先级数值越小越优先）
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
            onClick={openAdd}
          >
            添加节点
          </Button>
        </Stack>
      </Stack>

      {preheatResult && (
        <Alert
          severity={preheatResult.ok ? 'success' : 'warning'}
          onClose={() => setPreheatResult(null)}
        >
          <Typography variant="body2" sx={{ fontWeight: 600 }}>
            {preheatResult.endpointName} 预热测试{preheatResult.ok ? '成功' : '失败'}
          </Typography>
          <Typography variant="caption" component="div" sx={{ wordBreak: 'break-all' }}>
            {preheatResult.ok
              ? `任务 ID: ${preheatResult.taskId || '-'}（RequestId: ${preheatResult.requestId || '-'}）`
              : `${preheatResult.errorCode || 'ERROR'}: ${preheatResult.errorMessage || '请检查凭据与站点 ID'}`}
          </Typography>
        </Alert>
      )}

      {endpoints.map((ep, idx) => {
        const probe = probeMap[ep.id];
        const epType: DownloadEndpointType = ep.type || 'direct';
        const isPrimary =
          ep.priority === Math.min(...endpoints.map((x) => x.priority));
        const cdnMode = isCdnType(epType);
        const canPreheat = epType === 'esa' || epType === 'edgeone';

        return (
          <Card key={ep.id} variant="outlined">
            <CardContent sx={{ p: 2, '&:last-child': { pb: 2 } }}>
              <Stack
                direction={{ xs: 'column', sm: 'row' }}
                sx={{ gap: 1.5, alignItems: { sm: 'center' }, justifyContent: 'space-between' }}
              >
                <Box sx={{ minWidth: 0, flex: 1 }}>
                  <Stack
                    direction="row"
                    spacing={1}
                    sx={{ alignItems: 'center', flexWrap: 'wrap', mb: 0.5 }}
                  >
                    <Typography variant="subtitle1" sx={{ fontWeight: 600 }}>
                      {ep.name}
                    </Typography>
                    <Chip
                      size="small"
                      label={ENDPOINT_TYPE_SHORT[epType]}
                      color={cdnMode ? 'info' : 'default'}
                      variant={cdnMode ? 'filled' : 'outlined'}
                      sx={{ height: 22 }}
                    />
                    {isPrimary && (
                      <Chip size="small" label="默认优先" color="primary" sx={{ height: 22 }} />
                    )}
                    {cdnMode && ep.cdnConfig?.authType && (
                      <Chip
                        size="small"
                        label={
                          ep.cdnConfig.authType === 'none'
                            ? '无 URL 鉴权'
                            : `鉴权 Type ${ep.cdnConfig.authType}`
                        }
                        variant="outlined"
                        sx={{ height: 22 }}
                      />
                    )}
                    {cdnMode && ep.secretStatus?.originAuthSecret?.configured && (
                      <Chip
                        size="small"
                        icon={<CheckCircleOutlineIcon sx={{ fontSize: 14 }} />}
                        label="回源保护已配置"
                        color="success"
                        variant="outlined"
                        sx={{ height: 22 }}
                      />
                    )}
                    {probe && (
                      <Chip
                        size="small"
                        label={
                          probe.healthy && probe.latencyMs !== null
                            ? `${probe.latencyMs}ms`
                            : '探测不可用'
                        }
                        color={
                          !probe.healthy
                            ? 'error'
                            : (probe.latencyMs ?? 999) < 350
                              ? 'success'
                              : 'warning'
                        }
                        variant="outlined"
                        sx={{ height: 22 }}
                      />
                    )}
                  </Stack>
                  <Typography variant="body2" color="text.secondary" noWrap>
                    {ep.baseUrl}
                  </Typography>
                  <Typography variant="caption" color="text.secondary">
                    ID: {ep.id} · 优先级: {ep.priority} · 月限额:{' '}
                    {ep.monthlyQuotaBytes !== null
                      ? `${Math.round(ep.monthlyQuotaBytes / 1024 ** 3)} GB`
                      : '不限'}
                    {cdnMode && ep.cdnConfig
                      ? ` · 缓存路径: ${ep.cdnConfig.cachePathPrefix || '/c'}/*`
                      : ''}
                    {cdnMode && ep.cdnConfig?.autoPreheat ? ' · 上传后自动预热' : ''}
                  </Typography>
                </Box>

                <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
                  {cdnMode && (
                    <Button
                      size="small"
                      variant="outlined"
                      startIcon={<LinkOutlinedIcon />}
                      disabled={testingUrlId === ep.id}
                      onClick={() => void handleTestUrl(ep)}
                    >
                      {testingUrlId === ep.id ? '生成中...' : '生成测试链接'}
                    </Button>
                  )}
                  {canPreheat && (
                    <Button
                      size="small"
                      variant="outlined"
                      startIcon={<BoltOutlinedIcon />}
                      disabled={testingPreheatId === ep.id}
                      onClick={() => void handleTestPreheat(ep)}
                    >
                      {testingPreheatId === ep.id ? '提交中...' : '测试预热'}
                    </Button>
                  )}
                  {!isPrimary && (
                    <Button
                      size="small"
                      variant="text"
                      disabled={saving}
                      onClick={() => void setAsDefault(idx)}
                    >
                      设为默认
                    </Button>
                  )}
                  <Tooltip title={ep.enabled ? '已启用' : '已停用'}>
                    <Switch
                      size="small"
                      checked={ep.enabled}
                      disabled={saving}
                      onChange={() => void toggleEnabled(idx)}
                    />
                  </Tooltip>
                  <Tooltip title="编辑">
                    <IconButton size="small" onClick={() => openEdit(idx)}>
                      <EditOutlinedIcon fontSize="small" />
                    </IconButton>
                  </Tooltip>
                  <Tooltip title={endpoints.length <= 1 ? '至少保留一个节点' : '删除'}>
                    <span>
                      <IconButton
                        size="small"
                        color="error"
                        disabled={endpoints.length <= 1 || saving}
                        onClick={() => void deleteEndpoint(idx)}
                      >
                        <DeleteOutlineIcon fontSize="small" />
                      </IconButton>
                    </span>
                  </Tooltip>
                </Stack>
              </Stack>
            </CardContent>
          </Card>
        );
      })}

      {/* Console Setup Guides for ESA & EdgeOne */}
      <Accordion variant="outlined" disableGutters>
        <AccordionSummary expandIcon={<ExpandMoreIcon />}>
          <Typography variant="subtitle2" sx={{ fontWeight: 600 }}>
            阿里云 ESA / 腾讯云 EdgeOne 控制台配置步骤（必读）
          </Typography>
        </AccordionSummary>
        <AccordionDetails>
          <Stack spacing={2}>
            <Alert severity="warning" variant="outlined">
              <strong>Cloudflare 优选 CNAME 源站注意：</strong>若你的下载源站域名（如{' '}
              <code>test-drive-dl.openrealm.dev</code>）指向 Cloudflare 优选 CNAME，必须在 ESA /
              EdgeOne 的回源配置中显式指定 <strong>回源 Host 头</strong> 和{' '}
              <strong>回源 SNI</strong> 为下载节点真实域名，否则会出现 TLS 握手失败或 404/1014。
            </Alert>

            <Box>
              <Typography variant="subtitle2" sx={{ fontWeight: 700, mb: 0.5 }}>
                一、阿里云 ESA 控制台配置
              </Typography>
              <Typography variant="body2" color="text.secondary" component="div" sx={{ lineHeight: 1.8 }}>
                1. <strong>站点与源站</strong>：添加已备案加速域名，源站填写 OpenDrive 下载节点域名（HTTPS 443），开启「回源 Host」并设为下载节点域名。<br />
                2. <strong>回源保护（必配）</strong>：在「规则 → 修改回源请求头」新增自定义请求头{' '}
                <code>X-OpenDrive-Origin-Auth</code>（与本页填写的「回源共享密钥」一致）。<br />
                3. <strong>缓存规则</strong>：匹配路径前缀 <code>/c/*</code>，缓存策略选择「遵循源站 Cache-Control」，<strong>缓存键必须把鉴权参数排除在外</strong>：将缓存键设为「忽略查询参数」，或至少忽略鉴权参数 <code>auth_key</code>（Type A 的签名在 query 中）。否则每个新签名 URL 都会被视为不同的缓存键，导致缓存碎片化、几乎无法命中缓存。<br />
                4. <strong>URL 鉴权</strong>：推荐使用 <strong>Type A</strong>（与阿里云经典 CDN 一致），通过 ESA 边缘函数模板配置相同的主鉴权密钥与有效时长（如 1800 秒）。注意：ESA 边缘函数模板的 Type B 使用 Unix 秒时间戳、Type C 带连字符分隔。<br />
                5. <strong>分片回源（Range 回源）</strong>：在「规则 → 回源规则」开启「Range 分片回源」，大文件回源将按分片并发拉取并支持断点续传。<br />
                6. <strong>预热/刷新 API（可选）</strong>：在 RAM 创建仅授权 <code>esa:PreloadCaches</code> 与 <code>esa:PurgeCaches</code> 的 AccessKey，并填入站点的数字 <code>SiteId</code>。
              </Typography>
            </Box>

            <Divider />

            <Box>
              <Typography variant="subtitle2" sx={{ fontWeight: 700, mb: 0.5 }}>
                二、腾讯云 EdgeOne 控制台配置
              </Typography>
              <Typography variant="body2" color="text.secondary" component="div" sx={{ lineHeight: 1.8 }}>
                1. <strong>站点与源站</strong>：在站点下添加加速域名，源站设为 OpenDrive 下载节点域名（HTTPS 443），回源 Host 头设为下载节点域名。<br />
                2. <strong>回源保护（必配）</strong>：在「规则引擎」匹配 <code>URL Path 前缀为 /c/</code>，添加动作「修改回源 HTTP 请求头」，新增{' '}
                <code>X-OpenDrive-Origin-Auth</code> = 本页「回源共享密钥」。<br />
                3. <strong>缓存规则</strong>：规则引擎匹配 <code>/c/*</code>，开启「遵循源站缓存头」。边缘侧必须把鉴权参数排除在缓存键之外：EdgeOne Token 鉴权通过后会自动忽略鉴权参数（默认 <code>sign</code>）计算缓存键；仍建议在「缓存键」中显式设为忽略全部查询参数，避免鉴权参数进入缓存键造成缓存碎片化。<br />
                4. <strong>Token 鉴权</strong>：规则引擎添加动作「Token 鉴权」，推荐选择 <strong>鉴权方式 A</strong>（或 D），填写与本页一致的主鉴权密钥、参数名（默认 <code>sign</code>）与有效时长（如 1800 秒）；支持配置备用密钥实现无感轮换。<br />
                5. <strong>分片回源</strong>：在「站点加速 → 缓存配置」开启「分片回源」，提升大文件首次回源效率并支持 206 Range 下载。<br />
                6. <strong>预热/刷新 API（可选）</strong>：在 CAM 创建仅授权 <code>teo:CreatePrefetchTask</code> 与 <code>teo:CreatePurgeTask</code> 的 SecretId/SecretKey，并填入 <code>ZoneId</code>（如 <code>zone-xxxx</code>）。
              </Typography>
            </Box>
          </Stack>
        </AccordionDetails>
      </Accordion>

      {/* Add / Edit Endpoint Dialog */}
      <Dialog open={dialogOpen} onClose={() => setDialogOpen(false)} fullWidth maxWidth="sm">
        <DialogTitle>{editingIdx === null ? '添加下载加速节点' : '编辑下载加速节点'}</DialogTitle>
        <DialogContent dividers>
          <Stack spacing={2} sx={{ mt: 0.5 }}>
            {formError && <Alert severity="error">{formError}</Alert>}

            <FormControl fullWidth size="small">
              <InputLabel>节点类型</InputLabel>
              <Select
                label="节点类型"
                value={form.type}
                onChange={(e) => handleTypeChange(e.target.value as DownloadEndpointType)}
              >
                <MenuItem value="direct">{ENDPOINT_TYPE_LABELS.direct}</MenuItem>
                <MenuItem value="esa">{ENDPOINT_TYPE_LABELS.esa}</MenuItem>
                <MenuItem value="edgeone">{ENDPOINT_TYPE_LABELS.edgeone}</MenuItem>
                <MenuItem value="cdn-custom">{ENDPOINT_TYPE_LABELS['cdn-custom']}</MenuItem>
              </Select>
              <FormHelperText>
                {form.type === 'direct'
                  ? '直连源站或 Cloudflare 默认下载节点，每次下载生成一次性内部签名链接'
                  : '使用固定内容路径 /c/... + CDN 原生 URL 鉴权，使国内 CDN 可缓存命中并支持预热'}
              </FormHelperText>
            </FormControl>

            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
              <TextField
                fullWidth
                size="small"
                label="节点 ID"
                value={form.id}
                disabled={editingIdx !== null}
                onChange={(e) => setForm({ ...form, id: e.target.value })}
                helperText="唯一标识，如 dl-esa-cn"
              />
              <TextField
                fullWidth
                size="small"
                label="节点名称"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="如：阿里云 ESA 国内加速"
              />
            </Stack>

            <TextField
              fullWidth
              size="small"
              label="加速访问域名 (Base URL)"
              value={form.baseUrl}
              onChange={(e) => setForm({ ...form, baseUrl: e.target.value })}
              placeholder="https://cdn-dl.example.com"
              helperText="用户实际下载请求的公开域名，不要以 / 结尾"
            />

            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
              <TextField
                fullWidth
                size="small"
                type="number"
                label="优先级（越小越优先）"
                value={form.priority}
                onChange={(e) => setForm({ ...form, priority: e.target.value })}
              />
              <TextField
                fullWidth
                size="small"
                type="number"
                label="月免费额度 (GB，留空不限)"
                value={form.monthlyQuotaGb}
                onChange={(e) => setForm({ ...form, monthlyQuotaGb: e.target.value })}
              />
            </Stack>

            {isCdnType(form.type) && (
              <>
                <Divider>
                  <Chip size="small" label="URL 鉴权与缓存路径" />
                </Divider>

                <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
                  <FormControl fullWidth size="small">
                    <InputLabel>URL 鉴权方式</InputLabel>
                    <Select
                      label="URL 鉴权方式"
                      value={form.authType}
                      onChange={(e) => setForm({ ...form, authType: e.target.value as CdnAuthType })}
                    >
                      {availableAuthTypes.map((t) => (
                        <MenuItem key={t} value={t}>
                          {t === 'none'
                            ? '不启用 URL 鉴权（仅建议公开场景）'
                            : t === 'A'
                              ? 'Type A（推荐，查询参数签名）'
                              : `Type ${t}`}
                        </MenuItem>
                      ))}
                    </Select>
                  </FormControl>

                  <TextField
                    fullWidth
                    size="small"
                    label="缓存路径前缀"
                    value={form.cachePathPrefix}
                    onChange={(e) => setForm({ ...form, cachePathPrefix: e.target.value })}
                    helperText="需以 /c 开头，默认 /c"
                  />
                </Stack>

                {form.authType !== 'none' && (
                  <>
                    <TextField
                      fullWidth
                      size="small"
                      type="password"
                      label="主鉴权密钥（加密存储）"
                      value={form.authKey}
                      onChange={(e) => setForm({ ...form, authKey: e.target.value })}
                      placeholder={
                        editingEndpoint?.secretStatus?.authKey?.configured
                          ? '已加密配置（留空保持不变）'
                          : '与 CDN 控制台配置的主密钥一致'
                      }
                      helperText={
                        editingEndpoint?.secretStatus?.authKey?.configured
                          ? '状态：已加密保存，页面不回显明文'
                          : '将使用 AES-GCM + HKDF 加密存储于数据库'
                      }
                    />

                    {form.type === 'edgeone' && (
                      <TextField
                        fullWidth
                        size="small"
                        type="password"
                        label="备用鉴权密钥（可选，用于轮换）"
                        value={form.authKeyBackup}
                        onChange={(e) => setForm({ ...form, authKeyBackup: e.target.value })}
                        placeholder={
                          editingEndpoint?.secretStatus?.authKeyBackup?.configured
                            ? '已加密配置（留空保持不变）'
                            : '可选'
                        }
                      />
                    )}

                    {(form.authType === 'A' || form.authType === 'D') && (
                      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
                        <TextField
                          fullWidth
                          size="small"
                          label="鉴权参数名"
                          value={form.authParam}
                          onChange={(e) => setForm({ ...form, authParam: e.target.value })}
                          helperText={form.type === 'edgeone' ? '默认 sign' : '默认 auth_key'}
                        />
                        {form.authType === 'D' && (
                          <TextField
                            fullWidth
                            size="small"
                            label="时间戳参数名"
                            value={form.timeParam}
                            onChange={(e) => setForm({ ...form, timeParam: e.target.value })}
                            helperText="默认 t"
                          />
                        )}
                      </Stack>
                    )}

                    {((form.type === 'edgeone' && form.authType === 'D') ||
                      (form.type === 'esa' && form.authType === 'B')) && (
                      <FormControl fullWidth size="small">
                        <InputLabel>时间戳格式</InputLabel>
                        <Select
                          label="时间戳格式"
                          value={form.timestampFormat}
                          onChange={(e) =>
                            setForm({
                              ...form,
                              timestampFormat: e.target.value as EndpointFormState['timestampFormat'],
                            })
                          }
                        >
                          {form.type === 'edgeone' ? (
                            [
                              <MenuItem key="dec" value="dec">十进制 Unix 秒（默认）</MenuItem>,
                              <MenuItem key="hex" value="hex">十六进制 Unix 秒</MenuItem>,
                            ]
                          ) : (
                            [
                              <MenuItem key="unix" value="unix">十进制 Unix 秒（ESA 边缘函数模板默认）</MenuItem>,
                              <MenuItem key="yyyyMMddHHmm" value="yyyyMMddHHmm">UTC+8 YYYYMMDDHHmm（经典 CDN 兼容）</MenuItem>,
                            ]
                          )}
                        </Select>
                      </FormControl>
                    )}
                  </>
                )}

                <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
                  <TextField
                    fullWidth
                    size="small"
                    type="number"
                    label="鉴权有效期 (秒)"
                    value={form.authTtlSec}
                    onChange={(e) => setForm({ ...form, authTtlSec: e.target.value })}
                    helperText="需与 CDN 控制台有效时长匹配"
                  />
                  <TextField
                    fullWidth
                    size="small"
                    type="number"
                    label="源站缓存 TTL (天)"
                    value={form.cacheTtlDays}
                    onChange={(e) => setForm({ ...form, cacheTtlDays: e.target.value })}
                    helperText="Cache-Control max-age，内容寻址默认 30 天"
                  />
                </Stack>

                <Divider>
                  <Chip size="small" label="回源保护（防绕过 CDN 直刷源站）" />
                </Divider>

                <TextField
                  fullWidth
                  size="small"
                  label="回源鉴权请求头名称"
                  value={form.originAuthHeader}
                  onChange={(e) => setForm({ ...form, originAuthHeader: e.target.value })}
                  helperText="在 CDN 回源规则中附加此自定义请求头，默认 X-OpenDrive-Origin-Auth"
                />

                <Stack direction="row" spacing={1} sx={{ alignItems: 'flex-start' }}>
                  <TextField
                    fullWidth
                    size="small"
                    type="password"
                    label="回源共享密钥（必填，加密存储）"
                    value={form.originAuthSecret}
                    onChange={(e) => setForm({ ...form, originAuthSecret: e.target.value })}
                    placeholder={
                      editingEndpoint?.secretStatus?.originAuthSecret?.configured
                        ? '已加密配置（留空保持不变）'
                        : '点击右侧按钮生成随机密钥并填入 CDN 回源头'
                    }
                    helperText={
                      editingEndpoint?.secretStatus?.originAuthSecret?.configured
                        ? '已配置；未携带此请求头的 /c/* 直接访问会被拒绝 (403)'
                        : '未配置时源站将拒绝一切 /c/* 请求'
                    }
                  />
                  <Button
                    variant="outlined"
                    size="small"
                    startIcon={<KeyOutlinedIcon />}
                    sx={{ mt: 0.25, whiteSpace: 'nowrap', height: 40 }}
                    onClick={() => {
                      const next = generateRandomSecret(32);
                      setForm((p) => ({ ...p, originAuthSecret: next }));
                      copyText(next, '随机回源密钥');
                    }}
                  >
                    生成并复制
                  </Button>
                </Stack>

                {(form.type === 'esa' || form.type === 'edgeone') && (
                  <>
                    <Divider>
                      <Chip size="small" label="缓存预热与删除自动刷新（可选）" />
                    </Divider>

                    <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
                      <TextField
                        fullWidth
                        size="small"
                        label={form.type === 'edgeone' ? 'ZoneId（站点 ID）' : 'SiteId（站点数字 ID）'}
                        value={form.zoneId}
                        onChange={(e) => setForm({ ...form, zoneId: e.target.value })}
                        placeholder={form.type === 'edgeone' ? 'zone-xxxxxxxx' : '1234567890'}
                      />
                      <TextField
                        fullWidth
                        size="small"
                        label="OpenAPI 域名"
                        value={form.apiEndpoint}
                        onChange={(e) => setForm({ ...form, apiEndpoint: e.target.value })}
                        placeholder={
                          form.type === 'edgeone'
                            ? 'teo.tencentcloudapi.com'
                            : 'esa.cn-hangzhou.aliyuncs.com'
                        }
                        helperText={
                          form.type === 'edgeone'
                            ? '国际站可填 teo.intl.tencentcloudapi.com'
                            : '国际站可填 esa.ap-southeast-1.aliyuncs.com'
                        }
                      />
                    </Stack>

                    <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
                      <TextField
                        fullWidth
                        size="small"
                        type="password"
                        label={form.type === 'edgeone' ? 'SecretId（加密存储）' : 'AccessKey ID（加密存储）'}
                        value={form.apiAccessKeyId}
                        onChange={(e) => setForm({ ...form, apiAccessKeyId: e.target.value })}
                        placeholder={
                          editingEndpoint?.secretStatus?.apiAccessKeyId?.configured
                            ? '已加密配置（留空保持不变）'
                            : '最小权限子账号凭据'
                        }
                      />
                      <TextField
                        fullWidth
                        size="small"
                        type="password"
                        label={form.type === 'edgeone' ? 'SecretKey（加密存储）' : 'AccessKey Secret（加密存储）'}
                        value={form.apiAccessKeySecret}
                        onChange={(e) => setForm({ ...form, apiAccessKeySecret: e.target.value })}
                        placeholder={
                          editingEndpoint?.secretStatus?.apiAccessKeySecret?.configured
                            ? '已加密配置（留空保持不变）'
                            : '加密存储，永不回显'
                        }
                      />
                    </Stack>

                    <FormControlLabel
                      control={
                        <Switch
                          checked={form.autoPreheat}
                          onChange={(e) => setForm({ ...form, autoPreheat: e.target.checked })}
                        />
                      }
                      label="上传完成后自动预热到 CDN"
                    />
                    {form.autoPreheat && (
                      <TextField
                        fullWidth
                        size="small"
                        type="number"
                        label="自动预热单文件大小上限 (MB)"
                        value={form.autoPreheatMaxMb}
                        onChange={(e) => setForm({ ...form, autoPreheatMaxMb: e.target.value })}
                        helperText="超过此大小的文件需在网盘菜单中手动触发预热（默认 500 MB）"
                      />
                    )}
                    <FormControlLabel
                      control={
                        <Switch
                          checked={form.autoPurgeOnDelete}
                          onChange={(e) => setForm({ ...form, autoPurgeOnDelete: e.target.checked })}
                        />
                      }
                      label="删除文件时自动调用 API 刷新 CDN 缓存"
                    />
                  </>
                )}
              </>
            )}

            <FormControlLabel
              control={
                <Switch
                  checked={form.enabled}
                  onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
                />
              }
              label="启用此节点"
            />
          </Stack>
        </DialogContent>
        <DialogActions sx={{ px: 3, py: 2 }}>
          <Button onClick={() => setDialogOpen(false)} color="inherit">
            取消
          </Button>
          <Button variant="contained" disabled={saving} onClick={() => void submitForm()}>
            {saving ? '保存中...' : '保存节点'}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Test URL Result Dialog */}
      <Dialog
        open={Boolean(testUrlResult)}
        onClose={() => setTestUrlResult(null)}
        fullWidth
        maxWidth="sm"
      >
        <DialogTitle>CDN 鉴权测试链接</DialogTitle>
        <DialogContent dividers>
          {testUrlResult && (
            <Stack spacing={1.5}>
              {!testUrlResult.originAuthConfigured && (
                <Alert severity="warning">
                  该节点尚未配置「回源共享密钥」，源站目前会返回 403。请先编辑节点并设置回源密钥，同时在 CDN 回源规则中添加请求头{' '}
                  <code>{testUrlResult.originAuthHeader}</code>。
                </Alert>
              )}
              <Typography variant="body2" color="text.secondary">
                测试文件：{testUrlResult.sampleFileName}
                {testUrlResult.isSyntheticSample ? '（网盘暂无文件，使用虚拟样例路径）' : ''}
              </Typography>
              <TextField
                fullWidth
                size="small"
                multiline
                minRows={2}
                label="带 CDN 鉴权的完整下载链接"
                value={testUrlResult.url}
                slotProps={{ input: { readOnly: true } }}
              />
              <TextField
                fullWidth
                size="small"
                label="缓存键路径（去除鉴权参数后）"
                value={testUrlResult.cachePath}
                slotProps={{ input: { readOnly: true } }}
              />
              <Stack direction="row" spacing={1}>
                <Button
                  size="small"
                  variant="contained"
                  startIcon={<ContentCopyIcon />}
                  onClick={() => copyText(testUrlResult.url, '测试链接')}
                >
                  复制链接
                </Button>
                <Button
                  size="small"
                  variant="outlined"
                  startIcon={<ContentCopyIcon />}
                  onClick={() => copyText(`curl -I "${testUrlResult.url}"`, 'curl 命令')}
                >
                  复制 curl -I 命令
                </Button>
              </Stack>
            </Stack>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setTestUrlResult(null)}>关闭</Button>
        </DialogActions>
      </Dialog>
    </Stack>
  );
}
