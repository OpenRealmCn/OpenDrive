import type { ShareItem, ShareStatsResponse } from '@shared/types';
import BarChartOutlinedIcon from '@mui/icons-material/BarChartOutlined';
import CasinoOutlinedIcon from '@mui/icons-material/CasinoOutlined';
import CheckIcon from '@mui/icons-material/Check';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutlined';
import EditOutlinedIcon from '@mui/icons-material/EditOutlined';
import FolderOutlinedIcon from '@mui/icons-material/FolderOutlined';
import InsertDriveFileOutlinedIcon from '@mui/icons-material/InsertDriveFileOutlined';
import QrCode2OutlinedIcon from '@mui/icons-material/QrCode2Outlined';
import RefreshIcon from '@mui/icons-material/Refresh';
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
import FormControlLabel from '@mui/material/FormControlLabel';
import IconButton from '@mui/material/IconButton';
import InputAdornment from '@mui/material/InputAdornment';
import MenuItem from '@mui/material/MenuItem';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import Switch from '@mui/material/Switch';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableContainer from '@mui/material/TableContainer';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client';
import { formatBytes } from '../download/downloader';
import { QrCodeImage } from './QrCodeImage';

interface Props {
  onNotify: (msg: string) => void;
}

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
function randomCode(len = 6): string {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => CODE_CHARS[b % CODE_CHARS.length]).join('');
}

export function AdminSharesPanel({ onNotify }: Props) {
  const [shares, setShares] = useState<ShareItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [copiedToken, setCopiedToken] = useState<string | null>(null);

  // QR dialog
  const [qrShare, setQrShare] = useState<ShareItem | null>(null);

  // Edit dialog
  const [editShare, setEditShare] = useState<ShareItem | null>(null);
  const [editEnabled, setEditEnabled] = useState(true);
  const [editPasswordMode, setEditPasswordMode] = useState<'keep' | 'set' | 'clear'>('keep');
  const [editPassword, setEditPassword] = useState('');
  const [editExpiryMode, setEditExpiryMode] = useState<'keep' | '1' | '7' | '30' | 'none'>('keep');
  const [editMaxDownloads, setEditMaxDownloads] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);

  // Stats dialog
  const [statsToken, setStatsToken] = useState<string | null>(null);
  const [statsName, setStatsName] = useState('');
  const [statsData, setStatsData] = useState<ShareStatsResponse | null>(null);
  const [statsDays, setStatsDays] = useState(14);
  const [statsLoading, setStatsLoading] = useState(false);

  const loadShares = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await api.shares.list();
      setShares(res.shares);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载分享列表失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadShares();
  }, [loadShares]);

  const resolveUrl = (s: ShareItem) =>
    s.url.startsWith('http') ? s.url : `${window.location.origin}${s.url}`;

  const handleCopy = async (s: ShareItem) => {
    try {
      await navigator.clipboard.writeText(resolveUrl(s));
      setCopiedToken(s.token);
      onNotify('已复制分享链接');
      window.setTimeout(() => setCopiedToken(null), 2000);
    } catch {
      // ignore
    }
  };

  const handleToggleEnabled = async (s: ShareItem, nextEnabled: boolean) => {
    try {
      await api.shares.update(s.token, { enabled: nextEnabled });
      setShares((prev) =>
        prev.map((item) => (item.token === s.token ? { ...item, enabled: nextEnabled } : item))
      );
      onNotify(nextEnabled ? '已启用该分享' : '已暂停该分享');
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新状态失败');
    }
  };

  const openEdit = (s: ShareItem) => {
    setEditShare(s);
    setEditEnabled(s.enabled !== false);
    setEditPasswordMode('keep');
    setEditPassword('');
    setEditExpiryMode('keep');
    setEditMaxDownloads(s.maxDownloads ? String(s.maxDownloads) : '');
  };

  const handleSaveEdit = async () => {
    if (!editShare) return;
    setSavingEdit(true);
    setError('');
    try {
      const payload: {
        enabled?: boolean;
        password?: string | null;
        expiresInSec?: number | null;
        maxDownloads?: number | null;
      } = {
        enabled: editEnabled,
        maxDownloads: editMaxDownloads.trim() ? Number(editMaxDownloads) : null,
      };
      if (editPasswordMode === 'clear') {
        payload.password = null;
      } else if (editPasswordMode === 'set') {
        const pwd = editPassword.trim();
        if (pwd.length < 4 || pwd.length > 8) {
          setError('提取码长度需为 4~8 位');
          setSavingEdit(false);
          return;
        }
        payload.password = pwd;
      }
      if (editExpiryMode === 'none') {
        payload.expiresInSec = null;
      } else if (editExpiryMode !== 'keep') {
        payload.expiresInSec = Number(editExpiryMode) * 86400;
      }

      await api.shares.update(editShare.token, payload);
      setEditShare(null);
      onNotify('分享设置已更新');
      await loadShares();
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新分享失败');
    } finally {
      setSavingEdit(false);
    }
  };

  const handleRevoke = async (token: string) => {
    if (!window.confirm('确定要撤销并删除此分享链接吗？')) return;
    try {
      await api.shares.revoke(token);
      setShares((prev) => prev.filter((s) => s.token !== token));
      onNotify('已撤销分享');
    } catch (err) {
      setError(err instanceof Error ? err.message : '撤销失败');
    }
  };

  const loadStats = useCallback(async (token: string, days: number) => {
    setStatsLoading(true);
    try {
      const data = await api.shares.stats(token, days);
      setStatsData(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载访问统计失败');
    } finally {
      setStatsLoading(false);
    }
  }, []);

  const openStats = (s: ShareItem) => {
    setStatsToken(s.token);
    setStatsName(s.fileName || s.token);
    setStatsData(null);
    void loadStats(s.token, statsDays);
  };

  const maxDailyVal = statsData
    ? Math.max(1, ...statsData.daily.map((d) => Math.max(d.views, d.downloads, d.uniqueVisitors)))
    : 1;

  return (
    <Stack spacing={2}>
      <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between' }}>
        <Box>
          <Typography variant="h6" sx={{ fontWeight: 700 }}>
            分享链接管理
          </Typography>
          <Typography variant="body2" color="text.secondary">
            管理文件与文件夹分享、启停状态、提取码、有效期及访问统计
          </Typography>
        </Box>
        <Button startIcon={<RefreshIcon />} onClick={loadShares} disabled={loading} size="small">
          刷新
        </Button>
      </Stack>

      {error && <Alert severity="error">{error}</Alert>}

      <TableContainer component={Paper} variant="outlined" sx={{ borderRadius: 2 }}>
        <Table size="small">
          <TableHead>
            <TableRow>
              <TableCell>分享内容</TableCell>
              <TableCell width={80}>状态</TableCell>
              <TableCell width={90}>提取码</TableCell>
              <TableCell width={140}>有效期</TableCell>
              <TableCell width={140}>访问 / 访客 / 下载</TableCell>
              <TableCell width={200} align="right">
                操作
              </TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {loading ? (
              <TableRow>
                <TableCell colSpan={6} align="center" sx={{ py: 4 }}>
                  <CircularProgress size={24} />
                </TableCell>
              </TableRow>
            ) : shares.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} align="center" sx={{ py: 4 }}>
                  <Typography variant="body2" color="text.secondary">
                    暂无分享记录，可在文件列表中点击文件或文件夹的分享按钮创建
                  </Typography>
                </TableCell>
              </TableRow>
            ) : (
              shares.map((s) => {
                const isFolder = s.targetType === 'folder';
                const expired = Boolean(s.expiresAt && s.expiresAt <= Date.now());
                return (
                  <TableRow key={s.token} hover>
                    <TableCell>
                      <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                        {isFolder ? (
                          <FolderOutlinedIcon color="warning" fontSize="small" />
                        ) : (
                          <InsertDriveFileOutlinedIcon color="action" fontSize="small" />
                        )}
                        <Box sx={{ minWidth: 0 }}>
                          <Typography variant="body2" noWrap sx={{ fontWeight: 500,  maxWidth: 260 }}>
                            {s.fileName || s.token}
                          </Typography>
                          <Typography variant="caption" color="text.secondary">
                            {isFolder ? '文件夹' : formatBytes(s.fileSize ?? 0)}
                            {s.lastAccessedAt
                              ? ` · 最近访问 ${new Date(s.lastAccessedAt).toLocaleDateString()}`
                              : ''}
                          </Typography>
                        </Box>
                      </Stack>
                    </TableCell>
                    <TableCell>
                      <Switch
                        size="small"
                        checked={s.enabled !== false}
                        onChange={(_e, checked) => handleToggleEnabled(s, checked)}
                      />
                    </TableCell>
                    <TableCell>
                      <Chip
                        size="small"
                        label={s.hasPassword ? '有提取码' : '公开'}
                        color={s.hasPassword ? 'primary' : 'default'}
                        variant="outlined"
                      />
                    </TableCell>
                    <TableCell>
                      {s.expiresAt ? (
                        <Typography
                          variant="caption"
                          color={expired ? 'error.main' : 'text.secondary'}
                        >
                          {expired ? '已过期' : new Date(s.expiresAt).toLocaleString()}
                        </Typography>
                      ) : (
                        <Typography variant="caption" color="text.secondary">
                          永久有效
                        </Typography>
                      )}
                    </TableCell>
                    <TableCell>
                      <Typography variant="caption" color="text.secondary">
                        {s.viewCount ?? 0} / {s.uniqueVisitors ?? 0} / {s.downloadCount}
                        {s.maxDownloads ? `(${s.maxDownloads})` : ''}
                      </Typography>
                    </TableCell>
                    <TableCell align="right">
                      <Stack direction="row" spacing={0.25} sx={{ justifyContent: 'flex-end' }}>
                        <Tooltip title="复制链接">
                          <IconButton size="small" onClick={() => handleCopy(s)}>
                            {copiedToken === s.token ? (
                              <CheckIcon fontSize="small" color="success" />
                            ) : (
                              <ContentCopyIcon fontSize="small" />
                            )}
                          </IconButton>
                        </Tooltip>
                        <Tooltip title="二维码">
                          <IconButton size="small" onClick={() => setQrShare(s)}>
                            <QrCode2OutlinedIcon fontSize="small" />
                          </IconButton>
                        </Tooltip>
                        <Tooltip title="访问统计">
                          <IconButton size="small" onClick={() => openStats(s)}>
                            <BarChartOutlinedIcon fontSize="small" />
                          </IconButton>
                        </Tooltip>
                        <Tooltip title="编辑设置">
                          <IconButton size="small" onClick={() => openEdit(s)}>
                            <EditOutlinedIcon fontSize="small" />
                          </IconButton>
                        </Tooltip>
                        <Tooltip title="撤销分享">
                          <IconButton size="small" color="error" onClick={() => handleRevoke(s.token)}>
                            <DeleteOutlineIcon fontSize="small" />
                          </IconButton>
                        </Tooltip>
                      </Stack>
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </TableContainer>

      {/* QR Code Dialog */}
      <Dialog open={Boolean(qrShare)} onClose={() => setQrShare(null)} maxWidth="xs" fullWidth>
        <DialogTitle>分享二维码</DialogTitle>
        <DialogContent>
          {qrShare && (
            <Stack spacing={2} sx={{ alignItems: 'center',  py: 1 }}>
              <Typography variant="body2" sx={{ fontWeight: 600 }}>
                {qrShare.fileName}
              </Typography>
              <QrCodeImage value={resolveUrl(qrShare)} size={200} />
              <Typography variant="caption" color="text.secondary" sx={{ wordBreak: 'break-all' }}>
                {resolveUrl(qrShare)}
              </Typography>
            </Stack>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setQrShare(null)}>关闭</Button>
        </DialogActions>
      </Dialog>

      {/* Edit Share Dialog */}
      <Dialog open={Boolean(editShare)} onClose={() => setEditShare(null)} maxWidth="xs" fullWidth>
        <DialogTitle>编辑分享设置</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ pt: 1 }}>
            <FormControlLabel
              control={
                <Switch checked={editEnabled} onChange={(_e, v) => setEditEnabled(v)} />
              }
              label="启用分享"
            />
            <TextField
              select
              label="提取码操作"
              size="small"
              value={editPasswordMode}
              onChange={(e) => setEditPasswordMode(e.target.value as 'keep' | 'set' | 'clear')}
              fullWidth
            >
              <MenuItem value="keep">保持不变</MenuItem>
              <MenuItem value="set">设置 / 修改提取码</MenuItem>
              <MenuItem value="clear">清除提取码（改为公开）</MenuItem>
            </TextField>
            {editPasswordMode === 'set' && (
              <TextField
                label="新提取码（4~8 位）"
                size="small"
                value={editPassword}
                onChange={(e) => setEditPassword(e.target.value)}
                fullWidth
                slotProps={{
                  htmlInput: { maxLength: 8 },
                  input: {
                    endAdornment: (
                      <InputAdornment position="end">
                        <IconButton size="small" onClick={() => setEditPassword(randomCode(6))}>
                          <CasinoOutlinedIcon fontSize="small" />
                        </IconButton>
                      </InputAdornment>
                    ),
                  },
                }}
              />
            )}
            <TextField
              select
              label="有效期"
              size="small"
              value={editExpiryMode}
              onChange={(e) =>
                setEditExpiryMode(e.target.value as 'keep' | '1' | '7' | '30' | 'none')
              }
              fullWidth
            >
              <MenuItem value="keep">保持不变</MenuItem>
              <MenuItem value="1">重置为 1 天后过期</MenuItem>
              <MenuItem value="7">重置为 7 天后过期</MenuItem>
              <MenuItem value="30">重置为 30 天后过期</MenuItem>
              <MenuItem value="none">设为永久有效</MenuItem>
            </TextField>
            <TextField
              label="最大下载次数（留空为不限）"
              type="number"
              size="small"
              value={editMaxDownloads}
              onChange={(e) => setEditMaxDownloads(e.target.value)}
              fullWidth
              slotProps={{ htmlInput: { min: 1 } }}
            />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setEditShare(null)} color="inherit">
            取消
          </Button>
          <Button variant="contained" onClick={handleSaveEdit} disabled={savingEdit}>
            {savingEdit ? '保存中...' : '保存'}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Stats Dialog with simple per-day bar chart */}
      <Dialog
        open={Boolean(statsToken)}
        onClose={() => setStatsToken(null)}
        maxWidth="md"
        fullWidth
      >
        <DialogTitle>
          <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between' }}>
            <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
              访问统计：{statsName}
            </Typography>
            <TextField
              select
              size="small"
              value={statsDays}
              onChange={(e) => {
                const d = Number(e.target.value);
                setStatsDays(d);
                if (statsToken) void loadStats(statsToken, d);
              }}
              sx={{ width: 110 }}
            >
              <MenuItem value={7}>最近 7 天</MenuItem>
              <MenuItem value={14}>最近 14 天</MenuItem>
              <MenuItem value={30}>最近 30 天</MenuItem>
            </TextField>
          </Stack>
        </DialogTitle>
        <DialogContent>
          {statsLoading || !statsData ? (
            <Box sx={{ py: 5, display: 'flex', justifyContent: 'center' }}>
              <CircularProgress size={28} />
            </Box>
          ) : (
            <Stack spacing={2.5} sx={{ pt: 1 }}>
              <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
                <Card variant="outlined" sx={{ flex: 1 }}>
                  <CardContent sx={{ py: 1.5 }}>
                    <Typography variant="caption" color="text.secondary">
                      总浏览量
                    </Typography>
                    <Typography variant="h5" sx={{ fontWeight: 700 }}>
                      {statsData.viewCount}
                    </Typography>
                  </CardContent>
                </Card>
                <Card variant="outlined" sx={{ flex: 1 }}>
                  <CardContent sx={{ py: 1.5 }}>
                    <Typography variant="caption" color="text.secondary">
                      总下载次数
                    </Typography>
                    <Typography variant="h5" color="primary.main" sx={{ fontWeight: 700 }}>
                      {statsData.downloadCount}
                    </Typography>
                  </CardContent>
                </Card>
                <Card variant="outlined" sx={{ flex: 1 }}>
                  <CardContent sx={{ py: 1.5 }}>
                    <Typography variant="caption" color="text.secondary">
                      独立访客（近 {statsDays} 天）
                    </Typography>
                    <Typography variant="h5" color="success.main" sx={{ fontWeight: 700 }}>
                      {statsData.uniqueVisitors}
                    </Typography>
                  </CardContent>
                </Card>
              </Stack>

              {/* Simple daily bar chart */}
              <Paper variant="outlined" sx={{ p: 2, borderRadius: 2 }}>
                <Stack direction="row" spacing={2} sx={{ alignItems: 'center',  mb: 1.5 }}>
                  <Typography variant="caption" sx={{ fontWeight: 600 }}>
                    每日趋势
                  </Typography>
                  <Stack direction="row" spacing={1.5}>
                    <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
                      <Box sx={{ width: 10, height: 10, borderRadius: 0.5, bgcolor: 'info.main' }} />
                      <Typography variant="caption">浏览</Typography>
                    </Stack>
                    <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
                      <Box sx={{ width: 10, height: 10, borderRadius: 0.5, bgcolor: 'primary.main' }} />
                      <Typography variant="caption">下载</Typography>
                    </Stack>
                    <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
                      <Box sx={{ width: 10, height: 10, borderRadius: 0.5, bgcolor: 'success.main' }} />
                      <Typography variant="caption">独立访客</Typography>
                    </Stack>
                  </Stack>
                </Stack>
                <Box
                  sx={{
                    display: 'flex',
                    alignItems: 'flex-end',
                    gap: 0.75,
                    height: 140,
                    overflowX: 'auto',
                    pt: 1,
                  }}
                >
                  {statsData.daily.map((d) => (
                    <Tooltip
                      key={d.date}
                      title={`${d.date} — 浏览: ${d.views} · 下载: ${d.downloads} · 访客: ${d.uniqueVisitors}`}
                    >
                      <Box
                        sx={{
                          flex: 1,
                          minWidth: 18,
                          display: 'flex',
                          flexDirection: 'column',
                          alignItems: 'center',
                          height: '100%',
                          justifyContent: 'flex-end',
                        }}
                      >
                        <Box
                          sx={{
                            display: 'flex',
                            alignItems: 'flex-end',
                            gap: '2px',
                            height: 112,
                          }}
                        >
                          <Box
                            sx={{
                              width: 5,
                              height: `${Math.max(2, (d.views / maxDailyVal) * 100)}%`,
                              bgcolor: 'info.main',
                              borderRadius: '2px 2px 0 0',
                            }}
                          />
                          <Box
                            sx={{
                              width: 5,
                              height: `${Math.max(2, (d.downloads / maxDailyVal) * 100)}%`,
                              bgcolor: 'primary.main',
                              borderRadius: '2px 2px 0 0',
                            }}
                          />
                          <Box
                            sx={{
                              width: 5,
                              height: `${Math.max(2, (d.uniqueVisitors / maxDailyVal) * 100)}%`,
                              bgcolor: 'success.main',
                              borderRadius: '2px 2px 0 0',
                            }}
                          />
                        </Box>
                        <Typography
                          variant="caption"
                          color="text.secondary"
                          sx={{ fontSize: 10, mt: 0.5 }}
                        >
                          {d.date.slice(5)}
                        </Typography>
                      </Box>
                    </Tooltip>
                  ))}
                </Box>
              </Paper>
            </Stack>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setStatsToken(null)}>关闭</Button>
        </DialogActions>
      </Dialog>
    </Stack>
  );
}
