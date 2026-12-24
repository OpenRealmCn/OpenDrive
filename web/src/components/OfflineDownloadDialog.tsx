import CancelOutlinedIcon from '@mui/icons-material/CancelOutlined';
import CloudDownloadOutlinedIcon from '@mui/icons-material/CloudDownloadOutlined';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutlined';
import RefreshIcon from '@mui/icons-material/Refresh';
import ReplayIcon from '@mui/icons-material/Replay';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import Divider from '@mui/material/Divider';
import IconButton from '@mui/material/IconButton';
import LinearProgress from '@mui/material/LinearProgress';
import MenuItem from '@mui/material/MenuItem';
import Paper from '@mui/material/Paper';
import Select from '@mui/material/Select';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import type { OfflineConfig, OfflineJobItem, UploadDriverChoice } from '@shared/types';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api/client';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[idx]}`;
}

const STATUS_META: Record<
  OfflineJobItem['status'],
  { label: string; color: 'default' | 'info' | 'success' | 'error' | 'warning' }
> = {
  queued: { label: '排队中', color: 'default' },
  running: { label: '下载中', color: 'info' },
  done: { label: '已完成', color: 'success' },
  error: { label: '失败', color: 'error' },
  canceled: { label: '已取消', color: 'warning' },
};

export function OfflineDownloadDialog({
  open,
  onClose,
  currentFolderId,
  currentFolderName,
  defaultDriver,
  onJobCompleted,
  onActiveCountChange,
}: {
  open: boolean;
  onClose: () => void;
  currentFolderId: string | null;
  currentFolderName: string;
  defaultDriver: UploadDriverChoice;
  onJobCompleted: () => void;
  onActiveCountChange?: (count: number) => void;
}) {
  const [urlsText, setUrlsText] = useState('');
  const [fileName, setFileName] = useState('');
  const [driver, setDriver] = useState<UploadDriverChoice>(defaultDriver);
  const [jobs, setJobs] = useState<OfflineJobItem[]>([]);
  const [config, setConfig] = useState<OfflineConfig | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [speeds, setSpeeds] = useState<Record<string, number>>({});

  const prevBytesRef = useRef<Record<string, { bytes: number; ts: number }>>({});
  const completedIdsRef = useRef<Set<string>>(new Set());
  const tickingRef = useRef(false);

  useEffect(() => {
    setDriver(defaultDriver);
  }, [defaultDriver]);

  const updateJobsState = useCallback(
    (nextJobs: OfflineJobItem[]) => {
      const now = Date.now();
      const nextSpeeds: Record<string, number> = {};
      let newlyCompleted = false;

      for (const j of nextJobs) {
        if (j.status === 'done' && !completedIdsRef.current.has(j.id)) {
          completedIdsRef.current.add(j.id);
          newlyCompleted = true;
        }
        const prev = prevBytesRef.current[j.id];
        if (j.status === 'running' && prev && now > prev.ts) {
          const deltaBytes = Math.max(0, j.downloadedBytes - prev.bytes);
          const deltaSec = (now - prev.ts) / 1000;
          if (deltaSec > 0.2) {
            nextSpeeds[j.id] = deltaBytes / deltaSec;
          }
        }
        prevBytesRef.current[j.id] = { bytes: j.downloadedBytes, ts: now };
      }

      setSpeeds((cur) => ({ ...cur, ...nextSpeeds }));
      setJobs(nextJobs);
      const activeCount = nextJobs.filter((j) => j.status === 'queued' || j.status === 'running').length;
      onActiveCountChange?.(activeCount);
      if (newlyCompleted) {
        onJobCompleted();
      }
    },
    [onActiveCountChange, onJobCompleted]
  );

  const loadJobs = useCallback(async () => {
    try {
      const res = await api.offline.list();
      setConfig(res.config);
      updateJobsState(res.jobs);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载离线下载任务失败');
    }
  }, [updateJobsState]);

  useEffect(() => {
    if (!open) return;
    void loadJobs();
  }, [open, loadJobs]);

  // Self-continuing tick loop while dialog is open and jobs are active
  useEffect(() => {
    if (!open) return;
    const hasActive = jobs.some((j) => j.status === 'queued' || j.status === 'running');
    if (!hasActive) return;

    const timer = window.setInterval(async () => {
      if (tickingRef.current) return;
      tickingRef.current = true;
      try {
        const active = jobs.filter((j) => j.status === 'queued' || j.status === 'running');
        for (const job of active.slice(0, 2)) {
          await api.offline.tick(job.id).catch(() => {});
        }
        await loadJobs();
      } finally {
        tickingRef.current = false;
      }
    }, 1500);

    return () => window.clearInterval(timer);
  }, [open, jobs, loadJobs]);

  const parsedUrls = urlsText
    .split(/\r?\n/)
    .map((u) => u.trim())
    .filter(Boolean);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (parsedUrls.length === 0) return;
    setSubmitting(true);
    setError(null);
    try {
      await api.offline.create({
        urls: parsedUrls,
        fileName: parsedUrls.length === 1 && fileName.trim() ? fileName.trim() : undefined,
        folderId: currentFolderId,
        driver,
      });
      setUrlsText('');
      setFileName('');
      await loadJobs();
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建离线下载任务失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancel = async (id: string) => {
    try {
      await api.offline.cancel(id);
      await loadJobs();
    } catch (err) {
      setError(err instanceof Error ? err.message : '取消任务失败');
    }
  };

  const handleRetry = async (id: string) => {
    try {
      await api.offline.retry(id);
      await loadJobs();
    } catch (err) {
      setError(err instanceof Error ? err.message : '重试任务失败');
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await api.offline.delete(id);
      await loadJobs();
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除任务失败');
    }
  };

  return (
    <Dialog open={open} onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle>
        <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between' }}>
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
            <CloudDownloadOutlinedIcon color="primary" />
            <Typography variant="h6">离线下载</Typography>
          </Stack>
          <Tooltip title="刷新任务列表">
            <IconButton size="small" onClick={() => void loadJobs()}>
              <RefreshIcon fontSize="small" />
            </IconButton>
          </Tooltip>
        </Stack>
      </DialogTitle>

      <DialogContent dividers>
        <Stack spacing={2.5}>
          {error && (
            <Alert severity="error" onClose={() => setError(null)}>
              {error}
            </Alert>
          )}

          <Box component="form" onSubmit={handleSubmit}>
            <Stack spacing={1.5}>
              <TextField
                label="远程下载链接（每行一个，仅支持 http:// 或 https://）"
                placeholder={'https://example.com/archive.zip\nhttps://example.com/video.mp4'}
                multiline
                minRows={2}
                maxRows={5}
                fullWidth
                size="small"
                value={urlsText}
                onChange={(e) => setUrlsText(e.target.value)}
              />

              <Stack
                direction={{ xs: 'column', sm: 'row' }}
                spacing={1.5}
                sx={{ alignItems: { sm: 'center' } }}
              >
                <TextField
                  label="自定义文件名（可选，仅单链接生效）"
                  size="small"
                  value={fileName}
                  disabled={parsedUrls.length > 1}
                  onChange={(e) => setFileName(e.target.value)}
                  sx={{ flex: 1 }}
                />
                <Select
                  size="small"
                  value={driver}
                  onChange={(e) => setDriver(e.target.value as UploadDriverChoice)}
                  sx={{ minWidth: 130 }}
                >
                  <MenuItem value="auto">自动分流</MenuItem>
                  <MenuItem value="r2">R2 / 本地</MenuItem>
                  <MenuItem value="telegram">Telegram</MenuItem>
                </Select>
                <Button
                  type="submit"
                  variant="contained"
                  disabled={submitting || parsedUrls.length === 0}
                  startIcon={<CloudDownloadOutlinedIcon />}
                >
                  {submitting ? '提交中...' : `开始下载${parsedUrls.length > 1 ? ` (${parsedUrls.length})` : ''}`}
                </Button>
              </Stack>

              <Typography variant="caption" color="text.secondary">
                保存目录：{currentFolderName}
                {config
                  ? ` · 单文件上限 ${formatBytes(config.maxFileSizeBytes)} · 最大并发 ${config.maxConcurrentJobs} 个任务`
                  : ''}
              </Typography>
            </Stack>
          </Box>

          <Divider />

          <Stack spacing={1.2}>
            <Typography variant="subtitle2">任务列表（{jobs.length}）</Typography>
            {jobs.length === 0 ? (
              <Typography variant="body2" color="text.secondary" sx={{ py: 3, textAlign: 'center' }}>
                暂无离线下载任务
              </Typography>
            ) : (
              jobs.map((job) => {
                const meta = STATUS_META[job.status];
                const pct =
                  job.totalBytes && job.totalBytes > 0
                    ? Math.min(100, Math.round((job.downloadedBytes / job.totalBytes) * 100))
                    : job.status === 'done'
                      ? 100
                      : 0;
                const speed = speeds[job.id] ?? 0;
                return (
                  <Paper key={job.id} variant="outlined" sx={{ p: 1.5, borderRadius: 2 }}>
                    <Stack spacing={0.8}>
                      <Stack
                        direction="row"
                        sx={{ alignItems: 'center', justifyContent: 'space-between', gap: 1 }}
                      >
                        <Box sx={{ minWidth: 0, flex: 1 }}>
                          <Typography variant="body2" sx={{ fontWeight: 600 }} noWrap>
                            {job.fileName || job.url}
                          </Typography>
                          <Typography variant="caption" color="text.secondary" noWrap sx={{ display: 'block' }}>
                            {job.url}
                          </Typography>
                        </Box>

                        <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center', flexShrink: 0 }}>
                          {job.resolvedDriver && (
                            <Chip
                              size="small"
                              variant="outlined"
                              label={job.resolvedDriver.toUpperCase()}
                            />
                          )}
                          <Chip size="small" color={meta.color} label={meta.label} />
                          {(job.status === 'queued' || job.status === 'running') && (
                            <Tooltip title="取消任务">
                              <IconButton size="small" onClick={() => void handleCancel(job.id)}>
                                <CancelOutlinedIcon fontSize="small" />
                              </IconButton>
                            </Tooltip>
                          )}
                          {(job.status === 'error' || job.status === 'canceled') && (
                            <Tooltip title="重试">
                              <IconButton size="small" onClick={() => void handleRetry(job.id)}>
                                <ReplayIcon fontSize="small" />
                              </IconButton>
                            </Tooltip>
                          )}
                          <Tooltip title="删除记录">
                            <IconButton
                              size="small"
                              color="error"
                              onClick={() => void handleDelete(job.id)}
                            >
                              <DeleteOutlineIcon fontSize="small" />
                            </IconButton>
                          </Tooltip>
                        </Stack>
                      </Stack>

                      {(job.status === 'running' || job.status === 'queued' || job.status === 'done') && (
                        <Box>
                          <LinearProgress
                            variant={
                              job.status === 'running' && (!job.totalBytes || job.totalBytes <= 0)
                                ? 'indeterminate'
                                : 'determinate'
                            }
                            value={pct}
                            color={job.status === 'done' ? 'success' : 'primary'}
                            sx={{ height: 6, borderRadius: 3 }}
                          />
                          <Stack
                            direction="row"
                            sx={{ justifyContent: 'space-between', mt: 0.4 }}
                          >
                            <Typography variant="caption" color="text.secondary">
                              {formatBytes(job.downloadedBytes)}
                              {job.totalBytes ? ` / ${formatBytes(job.totalBytes)} (${pct}%)` : ''}
                            </Typography>
                            <Typography variant="caption" color="text.secondary">
                              {job.status === 'running' && speed > 0
                                ? `${formatBytes(speed)}/s`
                                : job.acceptRanges
                                  ? '支持断点分段'
                                  : ''}
                            </Typography>
                          </Stack>
                        </Box>
                      )}

                      {job.errorMessage && (
                        <Typography variant="caption" color="error">
                          {job.errorMessage}
                        </Typography>
                      )}
                    </Stack>
                  </Paper>
                );
              })
            )}
          </Stack>
        </Stack>
      </DialogContent>

      <DialogActions>
        <Button onClick={onClose}>关闭</Button>
      </DialogActions>
    </Dialog>
  );
}
