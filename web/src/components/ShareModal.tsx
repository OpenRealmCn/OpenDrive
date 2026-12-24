import type { FileItem, FolderItem, ShareItem } from '@shared/types';
import CasinoOutlinedIcon from '@mui/icons-material/CasinoOutlined';
import CheckIcon from '@mui/icons-material/Check';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import FolderOutlinedIcon from '@mui/icons-material/FolderOutlined';
import InsertDriveFileOutlinedIcon from '@mui/icons-material/InsertDriveFileOutlined';
import LinkIcon from '@mui/icons-material/Link';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import IconButton from '@mui/material/IconButton';
import InputAdornment from '@mui/material/InputAdornment';
import MenuItem from '@mui/material/MenuItem';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { useAppTheme } from '../theme/ThemeContext';
import { QrCodeImage } from './QrCodeImage';

export type ShareModalTarget =
  | { type: 'file'; item: FileItem }
  | { type: 'folder'; item: FolderItem };

interface Props {
  file?: FileItem | null;
  target?: ShareModalTarget | null;
  onClose: () => void;
}

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';

function generateRandomCode(len = 6): string {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < len; i++) {
    out += CODE_CHARS[bytes[i]! % CODE_CHARS.length];
  }
  return out;
}

export function ShareModal({ file, target, onClose }: Props) {
  const { siteConfig } = useAppTheme();
  const resolvedTarget: ShareModalTarget | null =
    target ?? (file ? { type: 'file', item: file } : null);

  const defaultDays =
    siteConfig.defaultShareExpiryDays === null ? '' : String(siteConfig.defaultShareExpiryDays);

  const [password, setPassword] = useState('');
  const [expiresMode, setExpiresMode] = useState<string>(defaultDays);
  const [customExpiry, setCustomExpiry] = useState('');
  const [maxDownloads, setMaxDownloads] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [created, setCreated] = useState<ShareItem | null>(null);
  const [createdPassword, setCreatedPassword] = useState('');
  const [copiedMode, setCopiedMode] = useState<'none' | 'link' | 'full'>('none');

  useEffect(() => {
    setPassword('');
    setExpiresMode(defaultDays);
    setCustomExpiry('');
    setMaxDownloads('');
    setError('');
    setCreated(null);
    setCreatedPassword('');
    setCopiedMode('none');
  }, [resolvedTarget?.item.id, resolvedTarget?.type, defaultDays]);

  if (!resolvedTarget) return null;

  const targetName = resolvedTarget.item.name;
  const isFolder = resolvedTarget.type === 'folder';

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError('');
    try {
      const trimmedPwd = password.trim();
      if (trimmedPwd && (trimmedPwd.length < 4 || trimmedPwd.length > 8)) {
        setError('提取码长度请设置为 4~8 位');
        setLoading(false);
        return;
      }

      let expiresInSec: number | null = null;
      let expiresAt: number | null = null;
      if (expiresMode === 'custom') {
        const parsed = Date.parse(customExpiry);
        if (!customExpiry || !Number.isFinite(parsed) || parsed <= Date.now()) {
          setError('请选择一个晚于当前时间的自定义过期时间');
          setLoading(false);
          return;
        }
        expiresAt = parsed;
      } else if (expiresMode) {
        expiresInSec = Number(expiresMode) * 86400;
      }

      const maxDl = maxDownloads ? Number(maxDownloads) : null;

      const share = await api.shares.create({
        targetType: resolvedTarget.type,
        fileId: isFolder ? undefined : resolvedTarget.item.id,
        folderId: isFolder ? resolvedTarget.item.id : undefined,
        password: trimmedPwd || null,
        expiresInSec,
        expiresAt,
        maxDownloads: maxDl,
      });
      setCreated(share);
      setCreatedPassword(trimmedPwd);
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建分享失败');
    } finally {
      setLoading(false);
    }
  };

  const fullUrl = created
    ? created.url.startsWith('http')
      ? created.url
      : `${window.location.origin}${created.url}`
    : '';

  const copyText = async (text: string, mode: 'link' | 'full') => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedMode(mode);
      window.setTimeout(() => setCopiedMode('none'), 2200);
    } catch {
      // ignore
    }
  };

  return (
    <Dialog open={Boolean(resolvedTarget)} onClose={onClose} maxWidth="xs" fullWidth>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1, pb: 1 }}>
        <LinkIcon color="primary" fontSize="small" />
        <Box sx={{ minWidth: 0, flex: 1 }}>
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
            <Typography variant="subtitle1" sx={{ fontWeight: 600 }}>
              {isFolder ? '分享文件夹' : '创建文件分享'}
            </Typography>
            <Chip
              size="small"
              icon={isFolder ? <FolderOutlinedIcon /> : <InsertDriveFileOutlinedIcon />}
              label={isFolder ? '文件夹' : '文件'}
              variant="outlined"
            />
          </Stack>
          <Typography variant="caption" color="text.secondary" noWrap sx={{ display: 'block' }}>
            {targetName}
          </Typography>
        </Box>
      </DialogTitle>

      {created ? (
        <>
          <DialogContent>
            <Stack spacing={2} sx={{ pt: 0.5 }}>
              <Alert severity="success" variant="outlined">
                分享链接已创建
              </Alert>

              <TextField
                label="分享链接"
                value={fullUrl}
                size="small"
                fullWidth
                slotProps={{ input: { readOnly: true } }}
              />

              {createdPassword && (
                <TextField
                  label="提取码"
                  value={createdPassword}
                  size="small"
                  fullWidth
                  slotProps={{ input: { readOnly: true } }}
                />
              )}

              <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center', pt: 0.5 }}>
                <QrCodeImage value={fullUrl} size={168} alt="分享二维码" />
                <Typography variant="caption" color="text.secondary" sx={{ mt: 0.75 }}>
                  手机扫码打开分享页
                </Typography>
              </Box>
            </Stack>
          </DialogContent>
          <DialogActions sx={{ px: 3, pb: 2.5, flexWrap: 'wrap', gap: 1 }}>
            <Button onClick={onClose} color="inherit">
              关闭
            </Button>
            <Button
              variant={createdPassword ? 'outlined' : 'contained'}
              startIcon={copiedMode === 'link' ? <CheckIcon /> : <ContentCopyIcon />}
              onClick={() => copyText(fullUrl, 'link')}
            >
              {copiedMode === 'link' ? '已复制链接' : '复制链接'}
            </Button>
            {createdPassword && (
              <Button
                variant="contained"
                startIcon={copiedMode === 'full' ? <CheckIcon /> : <ContentCopyIcon />}
                onClick={() => copyText(`链接: ${fullUrl} 提取码: ${createdPassword}`, 'full')}
              >
                {copiedMode === 'full' ? '已复制全部' : '复制链接和提取码'}
              </Button>
            )}
          </DialogActions>
        </>
      ) : (
        <form onSubmit={handleCreate}>
          <DialogContent>
            <Stack spacing={2} sx={{ pt: 1 }}>
              <TextField
                label="提取码（可选）"
                placeholder="留空表示公开访问，4~8 位"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                fullWidth
                size="small"
                slotProps={{
                  htmlInput: { maxLength: 8 },
                  input: {
                    endAdornment: (
                      <InputAdornment position="end">
                        <Tooltip title="随机生成 6 位提取码">
                          <IconButton
                            size="small"
                            edge="end"
                            onClick={() => setPassword(generateRandomCode(6))}
                            aria-label="随机生成提取码"
                          >
                            <CasinoOutlinedIcon fontSize="small" />
                          </IconButton>
                        </Tooltip>
                      </InputAdornment>
                    ),
                  },
                }}
              />
              <TextField
                select
                label="有效期"
                value={expiresMode}
                onChange={(e) => setExpiresMode(e.target.value)}
                fullWidth
                size="small"
              >
                <MenuItem value="1">1 天</MenuItem>
                <MenuItem value="7">7 天</MenuItem>
                <MenuItem value="30">30 天</MenuItem>
                <MenuItem value="custom">自定义时间</MenuItem>
                <MenuItem value="">永不过期</MenuItem>
              </TextField>

              {expiresMode === 'custom' && (
                <TextField
                  label="自定义过期时间"
                  type="datetime-local"
                  value={customExpiry}
                  onChange={(e) => setCustomExpiry(e.target.value)}
                  fullWidth
                  size="small"
                  slotProps={{ inputLabel: { shrink: true } }}
                />
              )}

              <TextField
                label="最大下载次数（可选）"
                type="number"
                placeholder="留空表示不限次"
                value={maxDownloads}
                onChange={(e) => setMaxDownloads(e.target.value)}
                fullWidth
                size="small"
                slotProps={{ htmlInput: { min: 1 } }}
              />
              {error && <Alert severity="error">{error}</Alert>}
            </Stack>
          </DialogContent>
          <DialogActions sx={{ px: 3, pb: 2.5 }}>
            <Button onClick={onClose} color="inherit">
              取消
            </Button>
            <Button type="submit" variant="contained" disabled={loading}>
              {loading ? '生成中...' : '生成分享链接'}
            </Button>
          </DialogActions>
        </form>
      )}
    </Dialog>
  );
}
