import type { FileItem, PublicShareBrowseResult, PublicShareInfo } from '@shared/types';
import ArrowDownwardIcon from '@mui/icons-material/ArrowDownward';
import ArrowUpwardIcon from '@mui/icons-material/ArrowUpward';
import CloudOutlinedIcon from '@mui/icons-material/CloudOutlined';
import DarkModeOutlinedIcon from '@mui/icons-material/DarkModeOutlined';
import DownloadOutlinedIcon from '@mui/icons-material/DownloadOutlined';
import FolderOutlinedIcon from '@mui/icons-material/FolderOutlined';
import GridViewIcon from '@mui/icons-material/GridView';
import KeyOutlinedIcon from '@mui/icons-material/KeyOutlined';
import LightModeOutlinedIcon from '@mui/icons-material/LightModeOutlined';
import NavigateNextIcon from '@mui/icons-material/NavigateNext';
import PauseCircleOutlineIcon from '@mui/icons-material/PauseCircleOutlined';
import ViewListIcon from '@mui/icons-material/ViewList';
import VisibilityOutlinedIcon from '@mui/icons-material/VisibilityOutlined';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Breadcrumbs from '@mui/material/Breadcrumbs';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardActionArea from '@mui/material/CardActionArea';
import CardContent from '@mui/material/CardContent';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Divider from '@mui/material/Divider';
import IconButton from '@mui/material/IconButton';
import InputAdornment from '@mui/material/InputAdornment';
import Link from '@mui/material/Link';
import MenuItem from '@mui/material/MenuItem';
import Pagination from '@mui/material/Pagination';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableContainer from '@mui/material/TableContainer';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import TextField from '@mui/material/TextField';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import { alpha } from '@mui/material/styles';
import { useCallback, useEffect, useState } from 'react';
import { api, getProbedEndpoints, type ProbedEndpoint } from '../api/client';
import { EndpointStatusBar } from '../components/EndpointStatusBar';
import { FileIcon } from '../components/FileIcon';
import { FilePreviewModal, type PreviewFileTarget } from '../components/FilePreviewModal';
import { downloadSegmentedWithFailover, formatBytes } from '../download/downloader';
import { useAppTheme } from '../theme/ThemeContext';
import { detectPreviewKind } from '../utils/preview';

const NAME_CLAMP_SX = {
  display: '-webkit-box',
  WebkitLineClamp: 2,
  WebkitBoxOrient: 'vertical',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  overflowWrap: 'anywhere',
  wordBreak: 'break-word',
  minWidth: 0,
} as const;

function isPreviewable(name: string, mime?: string | null): boolean {
  return detectPreviewKind(name, mime) !== 'unsupported';
}

export interface SharePreviewTarget {
  id: string;
  name: string;
  size: number;
  mime: string;
}

interface Props {
  token: string;
  /** Optional preview hook for integrator to wire in online file preview */
  onPreview?: (file: SharePreviewTarget) => void;
}

function formatExpiry(expiresAt: number | null): string {
  if (!expiresAt) return '永久有效';
  const diff = expiresAt - Date.now();
  if (diff <= 0) return '已过期';
  const days = Math.floor(diff / 86_400_000);
  const hours = Math.floor((diff % 86_400_000) / 3_600_000);
  if (days >= 1) return `剩余 ${days} 天 ${hours} 小时`;
  const mins = Math.max(1, Math.floor((diff % 3_600_000) / 60_000));
  return `剩余 ${hours > 0 ? `${hours} 小时 ` : ''}${mins} 分钟`;
}

export function ShareView({ token, onPreview }: Props) {
  const { siteConfig, resolvedMode, toggleLightDark } = useAppTheme();
  const [info, setInfo] = useState<PublicShareInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [password, setPassword] = useState('');
  const [verifying, setVerifying] = useState(false);

  const [endpoints, setEndpoints] = useState<ProbedEndpoint[]>([]);
  const [selectedEndpointId, setSelectedEndpointId] = useState('');
  const [probing, setProbing] = useState(false);

  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [previewFile, setPreviewFile] = useState<PreviewFileTarget | null>(null);
  const [downloadNote, setDownloadNote] = useState('');

  // Folder browsing state
  const [browsePath, setBrowsePath] = useState('');
  const [browseData, setBrowseData] = useState<PublicShareBrowseResult | null>(null);
  const [browseLoading, setBrowseLoading] = useState(false);
  const [viewMode, setViewMode] = useState<'list' | 'grid'>('list');
  const [sortBy, setSortBy] = useState<'name' | 'size' | 'updatedAt'>('name');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('asc');
  const [page, setPage] = useState(1);
  const PAGE_LIMIT = 50;

  const loadInfo = useCallback(
    async (track = true) => {
      setLoading(true);
      setError('');
      try {
        const data = await api.shares.publicInfo(token, track);
        setInfo(data);
      } catch (err) {
        setError(err instanceof Error ? err.message : '分享链接不存在或已失效');
      } finally {
        setLoading(false);
      }
    },
    [token]
  );

  const loadFolder = useCallback(
    async (pathStr: string, p = page, s = sortBy, o = sortOrder) => {
      setBrowseLoading(true);
      setError('');
      try {
        const res = await api.shares.publicBrowse(token, {
          path: pathStr || undefined,
          sort: s,
          order: o,
          page: p,
          limit: PAGE_LIMIT,
        });
        setBrowseData(res);
      } catch (err) {
        setError(err instanceof Error ? err.message : '加载目录失败');
      } finally {
        setBrowseLoading(false);
      }
    },
    [token, page, sortBy, sortOrder]
  );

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
    void loadInfo(true);
    void probe(false);
  }, [loadInfo, probe]);

  useEffect(() => {
    if (
      info &&
      info.targetType === 'folder' &&
      info.verified &&
      !info.disabled &&
      !info.expired
    ) {
      void loadFolder(browsePath, page, sortBy, sortOrder);
    }
  }, [info, browsePath, page, sortBy, sortOrder, loadFolder]);

  const handleVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password.trim()) return;
    setVerifying(true);
    setError('');
    try {
      await api.shares.publicVerify(token, password.trim());
      await loadInfo(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : '提取码验证失败');
    } finally {
      setVerifying(false);
    }
  };

  const handleDownload = async (fileId?: string) => {
    const key = fileId || '__root__';
    setDownloadingId(key);
    setDownloadNote('正在获取下载链接...');
    setError('');
    try {
      await downloadSegmentedWithFailover({
        getDownloadUrl: (epId) =>
          api.shares.publicDownloadUrl(token, {
            fileId,
            endpointId: epId,
          }),
        endpoints,
        preferredEndpointId: selectedEndpointId || undefined,
        onProgress: (_l, _t, txt) => setDownloadNote(txt),
      });
      await loadInfo(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : '下载失败');
    } finally {
      setDownloadingId(null);
      setDownloadNote('');
    }
  };

  const triggerPreview = useCallback(
    (target: SharePreviewTarget) => {
      if (onPreview) {
        onPreview(target);
      } else {
        setPreviewFile(target);
      }
    },
    [onPreview]
  );

  const isFolderShare = info?.targetType === 'folder';
  const remainingDownloads =
    info && info.maxDownloads !== null
      ? Math.max(0, info.maxDownloads - info.downloadCount)
      : null;

  const canAccessContent =
    Boolean(info) && !info!.disabled && !info!.expired && info!.verified;

  return (
    <Box
      sx={{
        minHeight: '100vh',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: isFolderShare && canAccessContent ? 'flex-start' : 'center',
        p: { xs: 1.5, sm: 3 },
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
          sx={{ position: 'absolute', top: 14, right: 14 }}
          color="inherit"
        >
          {resolvedMode === 'dark' ? <LightModeOutlinedIcon /> : <DarkModeOutlinedIcon />}
        </IconButton>
      </Tooltip>

      <Stack
        direction="row"
        spacing={1}
        sx={{ alignItems: 'center',  mb: 2.5, mt: isFolderShare && canAccessContent ? 1 : 0 }}
      >
        <CloudOutlinedIcon color="primary" />
        <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
          {siteConfig.siteTitle || 'OpenDrive'}
        </Typography>
        <Chip label="公开分享" size="small" variant="outlined" />
      </Stack>

      <Card
        sx={{
          width: '100%',
          maxWidth: isFolderShare && canAccessContent ? 960 : 500,
          borderRadius: 3,
        }}
      >
        <CardContent sx={{ p: { xs: 2.5, sm: 3.5 } }}>
          {loading && !info ? (
            <Box sx={{ py: 5, display: 'flex', justifyContent: 'center' }}>
              <CircularProgress size={32} />
            </Box>
          ) : !info ? (
            <Alert severity="error">{error || '分享链接不存在或已被撤销'}</Alert>
          ) : (
            <Stack spacing={2.5}>
              {/* Header: target icon + name + status chips */}
              <Stack
                direction={{ xs: 'column', sm: 'row' }}
                spacing={2}
               sx={{ alignItems: { xs: 'flex-start', sm: 'center' }, justifyContent: 'space-between' }}>
                <Stack direction="row" spacing={1.75} sx={{ alignItems: 'center',  minWidth: 0 }}>
                  {isFolderShare ? (
                    <Box
                      sx={{
                        width: 44,
                        height: 44,
                        borderRadius: 2,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        bgcolor: (t) => alpha(t.palette.warning.main, 0.14),
                        color: 'warning.main',
                        flexShrink: 0,
                      }}
                    >
                      <FolderOutlinedIcon fontSize="medium" />
                    </Box>
                  ) : (
                    <FileIcon mime={info.mime} name={info.fileName} size="lg" />
                  )}
                  <Box sx={{ minWidth: 0 }}>
                    <Typography variant="h6" title={info.fileName} sx={{ fontWeight: 700, ...NAME_CLAMP_SX }}>
                      {info.fileName}
                    </Typography>
                    <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap',  mt: 0.5 }}>
                      {!isFolderShare && (
                        <Chip size="small" label={formatBytes(info.fileSize)} variant="outlined" />
                      )}
                      {isFolderShare && (
                        <Chip size="small" label="文件夹分享" color="primary" variant="outlined" />
                      )}
                      <Chip
                        size="small"
                        label={formatExpiry(info.expiresAt)}
                        color={info.expired ? 'error' : 'default'}
                        variant="outlined"
                      />
                      {remainingDownloads !== null ? (
                        <Chip
                          size="small"
                          label={`剩余下载 ${remainingDownloads} / ${info.maxDownloads} 次`}
                          color={info.exhausted ? 'error' : 'default'}
                          variant="outlined"
                        />
                      ) : (
                        <Chip
                          size="small"
                          label={`已下载 ${info.downloadCount} 次`}
                          variant="outlined"
                        />
                      )}
                    </Stack>
                  </Box>
                </Stack>
              </Stack>

              <Divider />

              {info.disabled ? (
                <Alert severity="warning" icon={<PauseCircleOutlineIcon />}>
                  该分享已被创建者暂停访问，请稍后再试或联系分享者。
                </Alert>
              ) : info.expired ? (
                <Alert severity="error">该分享链接已过期，无法继续访问。</Alert>
              ) : !info.verified ? (
                <form onSubmit={handleVerify}>
                  <Stack spacing={2}>
                    <Typography variant="body2" color="text.secondary">
                      此分享受提取码保护，请输入提取码后继续：
                    </Typography>
                    <TextField
                      label="提取码"
                      placeholder="请输入提取码"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      autoFocus
                      fullWidth
                      size="small"
                      slotProps={{
                        input: {
                          startAdornment: (
                            <InputAdornment position="start">
                              <KeyOutlinedIcon fontSize="small" color="action" />
                            </InputAdornment>
                          ),
                        },
                      }}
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
              ) : isFolderShare ? (
                /* Folder Share Browser */
                <Stack spacing={2}>
                  {info.exhausted && (
                    <Alert severity="warning">
                      该分享已达到最大下载次数上限，仅支持浏览目录。
                    </Alert>
                  )}

                  {endpoints.length > 0 && (
                    <EndpointStatusBar
                      endpoints={endpoints}
                      selectedId={selectedEndpointId}
                      onSelect={setSelectedEndpointId}
                      onReprobe={() => probe(true)}
                      probing={probing}
                    />
                  )}

                  {/* Breadcrumbs + View/Sort Controls */}
                  <Stack
                    direction={{ xs: 'column', sm: 'row' }}
                    spacing={1.5}
                   sx={{ alignItems: { xs: 'stretch', sm: 'center' }, justifyContent: 'space-between' }}>
                    <Breadcrumbs
                      separator={<NavigateNextIcon fontSize="small" />}
                      sx={{ flexWrap: 'wrap' }}
                    >
                      {(browseData?.breadcrumbs ?? [{ id: 'root', name: info.fileName, path: '' }]).map(
                        (bc, idx, arr) => {
                          const isLast = idx === arr.length - 1;
                          return isLast ? (
                            <Typography key={bc.id} variant="body2" color="text.primary" sx={{ fontWeight: 600 }}>
                              {bc.name}
                            </Typography>
                          ) : (
                            <Link
                              key={bc.id}
                              component="button"
                              underline="hover"
                              color="inherit"
                              variant="body2"
                              onClick={() => {
                                setBrowsePath(bc.path);
                                setPage(1);
                              }}
                            >
                              {bc.name}
                            </Link>
                          );
                        }
                      )}
                    </Breadcrumbs>

                    <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                      <TextField
                        select
                        size="small"
                        value={sortBy}
                        onChange={(e) => {
                          setSortBy(e.target.value as 'name' | 'size' | 'updatedAt');
                          setPage(1);
                        }}
                        sx={{ minWidth: 110 }}
                      >
                        <MenuItem value="name">按名称</MenuItem>
                        <MenuItem value="size">按大小</MenuItem>
                        <MenuItem value="updatedAt">按时间</MenuItem>
                      </TextField>

                      <Tooltip title={sortOrder === 'asc' ? '升序' : '降序'}>
                        <IconButton
                          size="small"
                          onClick={() => {
                            setSortOrder((o) => (o === 'asc' ? 'desc' : 'asc'));
                            setPage(1);
                          }}
                        >
                          {sortOrder === 'asc' ? (
                            <ArrowUpwardIcon fontSize="small" />
                          ) : (
                            <ArrowDownwardIcon fontSize="small" />
                          )}
                        </IconButton>
                      </Tooltip>

                      <ToggleButtonGroup
                        size="small"
                        exclusive
                        value={viewMode}
                        onChange={(_e, v) => {
                          if (v) setViewMode(v);
                        }}
                      >
                        <ToggleButton value="list" aria-label="列表视图">
                          <ViewListIcon fontSize="small" />
                        </ToggleButton>
                        <ToggleButton value="grid" aria-label="网格视图">
                          <GridViewIcon fontSize="small" />
                        </ToggleButton>
                      </ToggleButtonGroup>
                    </Stack>
                  </Stack>

                  {error && <Alert severity="error">{error}</Alert>}
                  {downloadNote && <Alert severity="info">{downloadNote}</Alert>}

                  {browseLoading ? (
                    <Box sx={{ py: 5, display: 'flex', justifyContent: 'center' }}>
                      <CircularProgress size={28} />
                    </Box>
                  ) : !browseData ||
                    (browseData.folders.length === 0 && browseData.files.length === 0) ? (
                    <Paper variant="outlined" sx={{ p: 4, textAlign: 'center', borderRadius: 2 }}>
                      <Typography variant="body2" color="text.secondary">
                        此文件夹为空
                      </Typography>
                    </Paper>
                  ) : viewMode === 'list' ? (
                    <TableContainer component={Paper} variant="outlined" sx={{ borderRadius: 2 }}>
                      <Table size="small" sx={{ tableLayout: 'fixed', width: '100%' }}>
                        <TableHead>
                          <TableRow>
                            <TableCell>名称</TableCell>
                            <TableCell sx={{ width: { xs: 72, sm: 110 }, display: { xs: 'none', sm: 'table-cell' } }}>大小</TableCell>
                            <TableCell width={150} sx={{ display: { xs: 'none', sm: 'table-cell' } }}>
                              修改时间
                            </TableCell>
                            <TableCell align="right" sx={{ width: { xs: 84, sm: 120 } }}>
                              操作
                            </TableCell>
                          </TableRow>
                        </TableHead>
                        <TableBody>
                          {browseData.folders.map((folder) => {
                            const nextPath = browseData.folder.path
                              ? `${browseData.folder.path}/${folder.name}`
                              : folder.name;
                            return (
                              <TableRow
                                key={folder.id}
                                hover
                                sx={{ cursor: 'pointer' }}
                                onClick={() => {
                                  setBrowsePath(nextPath);
                                  setPage(1);
                                }}
                              >
                                <TableCell>
                                  <Stack direction="row" spacing={1.25} sx={{ alignItems: 'center', minWidth: 0 }}>
                                    <FolderOutlinedIcon color="warning" fontSize="small" sx={{ flexShrink: 0 }} />
                                    <Typography variant="body2" title={folder.name} sx={{ fontWeight: 500, ...NAME_CLAMP_SX }}>
                                      {folder.name}
                                    </Typography>
                                  </Stack>
                                </TableCell>
                                <TableCell sx={{ display: { xs: 'none', sm: 'table-cell' } }}>
                                  <Typography variant="caption" color="text.secondary">
                                    文件夹
                                  </Typography>
                                </TableCell>
                                <TableCell sx={{ display: { xs: 'none', sm: 'table-cell' } }}>
                                  <Typography variant="caption" color="text.secondary">
                                    {new Date(folder.updatedAt).toLocaleString()}
                                  </Typography>
                                </TableCell>
                                <TableCell align="right">
                                  <Button size="small" variant="text">
                                    打开
                                  </Button>
                                </TableCell>
                              </TableRow>
                            );
                          })}
                          {browseData.files.map((file: FileItem) => (
                            <TableRow key={file.id} hover>
                              <TableCell>
                                <Stack direction="row" spacing={1.25} sx={{ alignItems: 'center', minWidth: 0 }}>
                                  <Box sx={{ flexShrink: 0, display: 'flex' }}>
                                    <FileIcon mime={file.mime} name={file.name} size="sm" />
                                  </Box>
                                  <Typography
                                    variant="body2"
                                    title={file.name}
                                    data-testid="share-file-name"
                                    role={isPreviewable(file.name, file.mime) ? 'button' : undefined}
                                    tabIndex={isPreviewable(file.name, file.mime) ? 0 : undefined}
                                    onClick={() => {
                                      if (isPreviewable(file.name, file.mime)) {
                                        triggerPreview({ id: file.id, name: file.name, size: file.size, mime: file.mime });
                                      }
                                    }}
                                    onKeyDown={(e) => {
                                      if ((e.key === 'Enter' || e.key === ' ') && isPreviewable(file.name, file.mime)) {
                                        e.preventDefault();
                                        triggerPreview({ id: file.id, name: file.name, size: file.size, mime: file.mime });
                                      }
                                    }}
                                    sx={{
                                      ...NAME_CLAMP_SX,
                                      flex: 1,
                                      cursor: isPreviewable(file.name, file.mime) ? 'pointer' : 'default',
                                      '&:hover': isPreviewable(file.name, file.mime)
                                        ? { color: 'primary.main', textDecoration: 'underline' }
                                        : undefined,
                                    }}
                                  >
                                    {file.name}
                                  </Typography>
                                </Stack>
                              </TableCell>
                              <TableCell sx={{ display: { xs: 'none', sm: 'table-cell' } }}>
                                <Typography variant="caption" color="text.secondary">
                                  {formatBytes(file.size)}
                                </Typography>
                              </TableCell>
                              <TableCell sx={{ display: { xs: 'none', sm: 'table-cell' } }}>
                                <Typography variant="caption" color="text.secondary">
                                  {new Date(file.updatedAt).toLocaleString()}
                                </Typography>
                              </TableCell>
                              <TableCell align="right">
                                <Stack direction="row" spacing={0.5} sx={{ justifyContent: 'flex-end' }}>
                                  {(<Tooltip title="在线预览">
                                      <IconButton
                                        size="small"
                                        onClick={() =>
                                          triggerPreview({
                                            id: file.id,
                                            name: file.name,
                                            size: file.size,
                                            mime: file.mime,
                                          })
                                        }
                                      >
                                        <VisibilityOutlinedIcon fontSize="small" />
                                      </IconButton>
                                    </Tooltip>
                                  )}
                                  <Tooltip title="下载">
                                    <span>
                                      <IconButton
                                        size="small"
                                        color="primary"
                                        disabled={info.exhausted || downloadingId !== null}
                                        onClick={() => handleDownload(file.id)}
                                        aria-label={`下载 ${file.name}`}
                                      >
                                        {downloadingId === file.id ? (
                                          <CircularProgress size={16} />
                                        ) : (
                                          <DownloadOutlinedIcon fontSize="small" />
                                        )}
                                      </IconButton>
                                    </span>
                                  </Tooltip>
                                </Stack>
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </TableContainer>
                  ) : (
                    /* Grid View */
                    <Box
                      sx={{
                        display: 'grid',
                        gridTemplateColumns: {
                          xs: 'repeat(2, 1fr)',
                          sm: 'repeat(3, 1fr)',
                          md: 'repeat(4, 1fr)',
                        },
                        gap: 1.5,
                      }}
                    >
                      {browseData.folders.map((folder) => {
                        const nextPath = browseData.folder.path
                          ? `${browseData.folder.path}/${folder.name}`
                          : folder.name;
                        return (
                          <Card key={folder.id} variant="outlined" sx={{ borderRadius: 2, minWidth: 0 }}>
                            <CardActionArea
                              sx={{ p: 2, textAlign: 'center' }}
                              onClick={() => {
                                setBrowsePath(nextPath);
                                setPage(1);
                              }}
                            >
                              <FolderOutlinedIcon color="warning" sx={{ fontSize: 38, mb: 0.5 }} />
                              <Typography variant="body2" title={folder.name} sx={{ fontWeight: 500, width: '100%', ...NAME_CLAMP_SX, textAlign: 'center' }}>
                                {folder.name}
                              </Typography>
                            </CardActionArea>
                          </Card>
                        );
                      })}
                      {browseData.files.map((file) => (
                        <Card key={file.id} variant="outlined" sx={{ borderRadius: 2, p: 1.5, minWidth: 0 }}>
                          <Stack spacing={1} sx={{ alignItems: 'center', minWidth: 0, width: '100%' }}>
                            <FileIcon mime={file.mime} name={file.name} size="md" />
                            <Typography
                              variant="body2"
                              title={file.name}
                              data-testid="share-file-name"
                              role={isPreviewable(file.name, file.mime) ? 'button' : undefined}
                              tabIndex={isPreviewable(file.name, file.mime) ? 0 : undefined}
                              onClick={() => {
                                if (isPreviewable(file.name, file.mime)) {
                                  triggerPreview({ id: file.id, name: file.name, size: file.size, mime: file.mime });
                                }
                              }}
                              onKeyDown={(e) => {
                                if ((e.key === 'Enter' || e.key === ' ') && isPreviewable(file.name, file.mime)) {
                                  e.preventDefault();
                                  triggerPreview({ id: file.id, name: file.name, size: file.size, mime: file.mime });
                                }
                              }}
                              sx={{
                                ...NAME_CLAMP_SX,
                                width: '100%',
                                textAlign: 'center',
                                cursor: isPreviewable(file.name, file.mime) ? 'pointer' : 'default',
                                '&:hover': isPreviewable(file.name, file.mime)
                                  ? { color: 'primary.main', textDecoration: 'underline' }
                                  : undefined,
                              }}
                            >
                              {file.name}
                            </Typography>
                            <Typography variant="caption" color="text.secondary">
                              {formatBytes(file.size)}
                            </Typography>
                            <Stack direction="row" spacing={0.5}>
                              {(<Button
                                  size="small"
                                  variant="outlined"
                                  onClick={() =>
                                    triggerPreview({
                                      id: file.id,
                                      name: file.name,
                                      size: file.size,
                                      mime: file.mime,
                                    })
                                  }
                                >
                                  预览
                                </Button>
                              )}
                              <Button
                                size="small"
                                variant="contained"
                                disabled={info.exhausted || downloadingId !== null}
                                onClick={() => handleDownload(file.id)}
                              >
                                下载
                              </Button>
                            </Stack>
                          </Stack>
                        </Card>
                      ))}
                    </Box>
                  )}

                  {browseData && browseData.totalFiles > PAGE_LIMIT && (
                    <Box sx={{ display: 'flex', justifyContent: 'center', pt: 1 }}>
                      <Pagination
                        count={Math.ceil(browseData.totalFiles / PAGE_LIMIT)}
                        page={page}
                        onChange={(_e, p) => setPage(p)}
                        color="primary"
                        size="small"
                      />
                    </Box>
                  )}
                </Stack>
              ) : (
                /* Single File Share */
                <Stack spacing={2}>
                  {info.exhausted ? (
                    <Alert severity="warning">该分享已达到最大下载次数上限，无法继续下载。</Alert>
                  ) : (
                    <>
                      {endpoints.length > 0 && (
                        <EndpointStatusBar
                          endpoints={endpoints}
                          selectedId={selectedEndpointId}
                          onSelect={setSelectedEndpointId}
                          onReprobe={() => probe(true)}
                          probing={probing}
                        />
                      )}
                      {error && <Alert severity="error">{error}</Alert>}
                      {downloadNote && <Alert severity="info">{downloadNote}</Alert>}
                      <Stack direction="row" spacing={1.5}>
                        {(<Button
                            variant="outlined"
                            size="large"
                            startIcon={<VisibilityOutlinedIcon />}
                            onClick={() =>
                              triggerPreview({
                                id: info.token,
                                name: info.fileName,
                                size: info.fileSize,
                                mime: info.mime,
                              })
                            }
                          >
                            在线预览
                          </Button>
                        )}
                        <Button
                          variant="contained"
                          size="large"
                          fullWidth
                          startIcon={<DownloadOutlinedIcon />}
                          disabled={downloadingId !== null}
                          onClick={() => handleDownload()}
                        >
                          {downloadingId ? '正在下载...' : '立即下载'}
                        </Button>
                      </Stack>
                    </>
                  )}
                </Stack>
              )}
            </Stack>
          )}
        </CardContent>
      </Card>
      <FilePreviewModal
        open={Boolean(previewFile)}
        file={previewFile}
        siblings={
          isFolderShare && browseData
            ? browseData.files.map((f) => ({
                id: f.id,
                name: f.name,
                size: f.size,
                mime: f.mime,
                driver: f.driver,
                sha256: f.sha256,
              }))
            : []
        }
        onSelectFile={(f) => setPreviewFile(f)}
        resolvePreviewUrl={(f) =>
          api.shares.publicDownloadUrl(token, {
            fileId: isFolderShare ? f.id : undefined,
            endpointId: selectedEndpointId || undefined,
            inline: true,
          })
        }
        onDownload={(f) => {
          void handleDownload(isFolderShare ? f.id : undefined);
        }}
        onClose={() => setPreviewFile(null)}
      />
    </Box>
  );
}
