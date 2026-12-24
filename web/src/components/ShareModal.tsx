import type { FileItem, ShareItem } from '@shared/types';
import CheckIcon from '@mui/icons-material/Check';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import LinkIcon from '@mui/icons-material/Link';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import InputAdornment from '@mui/material/InputAdornment';
import MenuItem from '@mui/material/MenuItem';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { useState } from 'react';
import { api } from '../api/client';
import { formatBytes } from '../download/downloader';
import { useAppTheme } from '../theme/ThemeContext';
import { FileIcon } from './FileIcon';

interface Props {
  file: FileItem;
  onClose: () => void;
}

export function ShareModal({ file, onClose }: Props) {
  const { siteConfig } = useAppTheme();
  const [password, setPassword] = useState('');
  const [expiresDays, setExpiresDays] = useState(
    siteConfig.defaultShareExpiryDays === null ? '' : String(siteConfig.defaultShareExpiryDays)
  );
  const [maxDownloads, setMaxDownloads] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [created, setCreated] = useState<ShareItem | null>(null);
  const [copied, setCopied] = useState(false);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError('');
    try {
      const days = Number(expiresDays);
      const maxDl = Number(maxDownloads);
      const share = await api.shares.create({
        fileId: file.id,
        password: password.trim() || null,
        expiresInSec: expiresDays && Number.isFinite(days) && days > 0 ? days * 86400 : null,
        maxDownloads: maxDownloads && Number.isFinite(maxDl) && maxDl > 0 ? Math.floor(maxDl) : null,
      });
      setCreated(share);
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建分享失败');
    } finally {
      setLoading(false);
    }
  };

  const shareFullUrl = created
    ? created.url.startsWith('http')
      ? created.url
      : `${window.location.origin}${created.url}`
    : '';

  const copyLink = async () => {
    if (!shareFullUrl) return;
    await navigator.clipboard.writeText(shareFullUrl);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  };

  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="xs">
      <DialogTitle sx={{ pb: 1 }}>
        <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center' }}>
          <FileIcon name={file.name} mime={file.mime} size="sm" />
          <Box sx={{ minWidth: 0 }}>
            <Typography variant="subtitle1" noWrap>
              创建外链分享
            </Typography>
            <Typography variant="caption" color="text.secondary" noWrap sx={{ display: 'block' }}>
              {file.name} · {formatBytes(file.size)}
            </Typography>
          </Box>
        </Stack>
      </DialogTitle>

      {created ? (
        <>
          <DialogContent>
            <Stack spacing={2} sx={{ pt: 1 }}>
              <Alert severity="success">分享链接已生成</Alert>
              <TextField
                label="公开分享链接"
                value={shareFullUrl}
                fullWidth
                size="small"
                slotProps={{ input: {
                  readOnly: true,
                  startAdornment: (
                    <InputAdornment position="start">
                      <LinkIcon fontSize="small" />
                    </InputAdornment>
                  ),
                } }}
              />
              {password.trim() && (
                <Typography variant="body2" color="text.secondary">
                  提取码：<strong>{password.trim()}</strong>
                </Typography>
              )}
            </Stack>
          </DialogContent>
          <DialogActions sx={{ px: 3, pb: 2.5 }}>
            <Button onClick={onClose} color="inherit">
              关闭
            </Button>
            <Button
              variant="contained"
              startIcon={copied ? <CheckIcon /> : <ContentCopyIcon />}
              onClick={copyLink}
            >
              {copied ? '已复制链接' : '复制链接'}
            </Button>
          </DialogActions>
        </>
      ) : (
        <form onSubmit={handleCreate}>
          <DialogContent>
            <Stack spacing={2} sx={{ pt: 1 }}>
              <TextField
                label="提取码（可选）"
                placeholder="留空表示公开访问，4~32 位"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                fullWidth
                size="small"
                slotProps={{ htmlInput: { maxLength: 32 } }}
              />
              <TextField
                select
                label="有效期"
                value={expiresDays}
                onChange={(e) => setExpiresDays(e.target.value)}
                fullWidth
                size="small"
              >
                <MenuItem value="1">1 天</MenuItem>
                <MenuItem value="7">7 天</MenuItem>
                <MenuItem value="30">30 天</MenuItem>
                <MenuItem value="">永不过期</MenuItem>
              </TextField>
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
