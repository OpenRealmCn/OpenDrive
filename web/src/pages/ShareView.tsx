import type { PublicShareInfo } from '@shared/types';
import CloudOutlinedIcon from '@mui/icons-material/CloudOutlined';
import DarkModeOutlinedIcon from '@mui/icons-material/DarkModeOutlined';
import DownloadOutlinedIcon from '@mui/icons-material/DownloadOutlined';
import KeyOutlinedIcon from '@mui/icons-material/KeyOutlined';
import LightModeOutlinedIcon from '@mui/icons-material/LightModeOutlined';
import VisibilityOutlinedIcon from '@mui/icons-material/VisibilityOutlined';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Divider from '@mui/material/Divider';
import IconButton from '@mui/material/IconButton';
import InputAdornment from '@mui/material/InputAdornment';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import { alpha } from '@mui/material/styles';
import { useCallback, useEffect, useState } from 'react';
import { api, getProbedEndpoints, type ProbedEndpoint } from '../api/client';
import { EndpointStatusBar } from '../components/EndpointStatusBar';
import { FileIcon } from '../components/FileIcon';
import { FilePreviewModal } from '../components/FilePreviewModal';
import { downloadSegmentedWithFailover, formatBytes } from '../download/downloader';
import { useAppTheme } from '../theme/ThemeContext';

interface Props {
  token: string;
}

export function ShareView({ token }: Props) {
  const { siteConfig, resolvedMode, toggleLightDark } = useAppTheme();
  const [info, setInfo] = useState<PublicShareInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [password, setPassword] = useState('');
  const [verifying, setVerifying] = useState(false);

  const [endpoints, setEndpoints] = useState<ProbedEndpoint[]>([]);
  const [selectedEndpointId, setSelectedEndpointId] = useState('');
  const [probing, setProbing] = useState(false);

  const [downloading, setDownloading] = useState(false);
  const [downloadNote, setDownloadNote] = useState('');
  const [previewOpen, setPreviewOpen] = useState(false);

  const loadInfo = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await api.shares.publicInfo(token);
      setInfo(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : '分享链接不存在或已失效');
    } finally {
      setLoading(false);
    }
  }, [token]);

  const probe = useCallback(async (force = false) => {
    setProbing(true);
    try {
      const list = await getProbedEndpoints(force);
      setEndpoints(list);
      if (list.length > 0) {
        setSelectedEndpointId((prev) =>
          prev && list.some((e) => e.id === prev) ? prev : list[0]!.id
        );
      }
    } catch {
      // ignore
    } finally {
      setProbing(false);
    }
  }, []);

  useEffect(() => {
    void loadInfo();
    void probe(false);
  }, [loadInfo, probe]);

  const handleVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password.trim()) return;
    setVerifying(true);
    setError('');
    try {
      await api.shares.publicVerify(token, password.trim());
      await loadInfo();
    } catch (err) {
      setError(err instanceof Error ? err.message : '提取码验证失败');
    } finally {
      setVerifying(false);
    }
  };

  const handleDownload = async () => {
    setDownloading(true);
    setDownloadNote('正在获取下载链接...');
    setError('');
    try {
      await downloadSegmentedWithFailover({
        getDownloadUrl: (epId) => api.shares.publicDownloadUrl(token, { endpointId: epId }),
        endpoints,
        preferredEndpointId: selectedEndpointId || undefined,
        onProgress: (_l, _t, txt) => setDownloadNote(txt),
      });
      await loadInfo();
    } catch (err) {
      setError(err instanceof Error ? err.message : '下载失败');
    } finally {
      setDownloading(false);
      setDownloadNote('');
    }
  };

  return (
    <Box
      sx={{
        minHeight: '100vh',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        p: 2,
        position: 'relative',
        background: (t) =>
          t.palette.mode === 'dark'
            ? `radial-gradient(circle at 80% 15%, ${alpha(t.palette.primary.main, 0.14)}, transparent 50%), #121417`
            : `radial-gradient(circle at 80% 15%, ${alpha(t.palette.primary.main, 0.1)}, transparent 50%), #f5f7fa`,
      }}
    >
      <Tooltip title={resolvedMode === 'dark' ? '切换浅色模式' : '切换深色模式'}>
        <IconButton
          onClick={toggleLightDark}
          sx={{ position: 'absolute', top: 16, right: 16 }}
        >
          {resolvedMode === 'dark' ? <LightModeOutlinedIcon /> : <DarkModeOutlinedIcon />}
        </IconButton>
      </Tooltip>

      <Stack direction="row" spacing={1} sx={{ mb: 2.5, alignItems: 'center' }}>
        <CloudOutlinedIcon color="primary" />
        <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
          {siteConfig.siteTitle || 'OpenDrive'} · 文件分享
        </Typography>
      </Stack>

      <Card sx={{ width: '100%', maxWidth: 480, p: { xs: 1, sm: 2 } }}>
        <CardContent>
          {loading ? (
            <Stack spacing={2} sx={{ py: 5, alignItems: 'center' }}>
              <CircularProgress size={32} />
              <Typography variant="body2" color="text.secondary">
                正在加载分享信息...
              </Typography>
            </Stack>
          ) : !info ? (
            <Alert severity="error">{error || '分享链接不存在或已失效'}</Alert>
          ) : (
            <Stack spacing={2.5}>
              <Stack direction="row" spacing={2} sx={{ alignItems: 'center' }}>
                <FileIcon name={info.fileName} mime={info.mime} size="lg" />
                <Box sx={{ minWidth: 0, flex: 1 }}>
                  <Typography variant="h6" noWrap title={info.fileName}>
                    {info.fileName}
                  </Typography>
                  <Stack direction="row" spacing={0.75} sx={{ mt: 0.75, gap: 0.75, flexWrap: 'wrap' }}>
                    <Chip size="small" label={formatBytes(info.fileSize)} variant="outlined" />
                    <Chip size="small" label={info.driver.toUpperCase()} color="primary" variant="outlined" />
                    {info.mime && (
                      <Chip
                        size="small"
                        label={info.mime}
                        variant="outlined"
                        sx={{ maxWidth: 180 }}
                      />
                    )}
                  </Stack>
                </Box>
              </Stack>

              <Stack
                direction="row"
                sx={{ px: 1.5,
                  py: 1,
                  borderRadius: 2,
                  bgcolor: (t) =>
                    t.palette.mode === 'dark' ? 'rgba(255,255,255,0.03)' : 'rgba(15,23,42,0.03)', justifyContent: 'space-between' }}
              >
                <Typography variant="caption" color="text.secondary">
                  已下载 {info.downloadCount}
                  {info.maxDownloads ? ` / ${info.maxDownloads} 次` : ' 次'}
                </Typography>
                <Typography variant="caption" color="text.secondary">
                  {info.expiresAt
                    ? `有效期至 ${new Date(info.expiresAt).toLocaleString('zh-CN')}`
                    : '永久有效'}
                </Typography>
              </Stack>

              <Divider />

              {info.expired ? (
                <Alert severity="warning">此分享链接已过期</Alert>
              ) : info.exhausted ? (
                <Alert severity="warning">此分享链接已达到最大下载次数</Alert>
              ) : info.hasPassword && !info.verified ? (
                <form onSubmit={handleVerify}>
                  <Stack spacing={2}>
                    <TextField
                      label="请输入提取码"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      autoFocus
                      fullWidth
                      size="small"
                      placeholder="输入分享者提供的提取码"
                      slotProps={{ input: {
                        startAdornment: (
                          <InputAdornment position="start">
                            <KeyOutlinedIcon fontSize="small" color="action" />
                          </InputAdornment>
                        ),
                      } }}
                    />
                    {error && <Alert severity="error">{error}</Alert>}
                    <Button
                      type="submit"
                      variant="contained"
                      size="large"
                      fullWidth
                      disabled={verifying || !password.trim()}
                    >
                      {verifying ? '验证中...' : '验证提取码'}
                    </Button>
                  </Stack>
                </form>
              ) : (
                <Stack spacing={2}>
                  <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between' }}>
                    <Typography variant="body2" color="text.secondary">
                      下载节点
                    </Typography>
                    <EndpointStatusBar
                      endpoints={endpoints}
                      selectedId={selectedEndpointId}
                      probing={probing}
                      onSelect={setSelectedEndpointId}
                      onReprobe={() => void probe(true)}
                    />
                  </Stack>

                  {error && <Alert severity="error">{error}</Alert>}
                  {downloadNote && <Alert severity="info">{downloadNote}</Alert>}

                  <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.25}>
                    <Button
                      variant="outlined"
                      size="large"
                      fullWidth
                      startIcon={<VisibilityOutlinedIcon />}
                      onClick={() => setPreviewOpen(true)}
                      sx={{ py: 1.25 }}
                    >
                      在线预览
                    </Button>
                    <Button
                      variant="contained"
                      size="large"
                      fullWidth
                      startIcon={<DownloadOutlinedIcon />}
                      disabled={downloading}
                      onClick={() => void handleDownload()}
                      sx={{ py: 1.25 }}
                    >
                      {downloading ? '准备下载中...' : `下载文件 (${formatBytes(info.fileSize)})`}
                    </Button>
                  </Stack>
                </Stack>
              )}
            </Stack>
          )}
        </CardContent>
      </Card>

      {info && (
        <FilePreviewModal
          open={previewOpen}
          file={{
            id: info.token,
            name: info.fileName,
            size: info.fileSize,
            mime: info.mime,
            driver: info.driver,
          }}
          resolvePreviewUrl={() =>
            api.shares.publicDownloadUrl(token, {
              endpointId: selectedEndpointId || undefined,
              inline: true,
            })
          }
          onDownload={() => void handleDownload()}
          onClose={() => setPreviewOpen(false)}
        />
      )}
    </Box>
  );
}
