import CancelOutlinedIcon from '@mui/icons-material/CancelOutlined';
import CheckCircleOutlineIcon from '@mui/icons-material/CheckCircleOutlined';
import CloudUploadOutlinedIcon from '@mui/icons-material/CloudUploadOutlined';
import DeleteSweepOutlinedIcon from '@mui/icons-material/DeleteSweepOutlined';
import ErrorOutlineIcon from '@mui/icons-material/ErrorOutlined';
import ExpandLessIcon from '@mui/icons-material/ExpandLess';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import PauseCircleOutlineIcon from '@mui/icons-material/PauseCircleOutlined';
import PlayCircleOutlineIcon from '@mui/icons-material/PlayCircleOutlined';
import ReplayIcon from '@mui/icons-material/Replay';
import Badge from '@mui/material/Badge';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import Collapse from '@mui/material/Collapse';
import Divider from '@mui/material/Divider';
import IconButton from '@mui/material/IconButton';
import LinearProgress from '@mui/material/LinearProgress';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import { useState } from 'react';
import { formatBytes } from '../download/downloader';
import type { UploadTaskState } from '../upload/uploader';

interface Props {
  tasks: UploadTaskState[];
  onPause?: (localId: string) => void;
  onResume?: (localId: string) => void;
  onCancel: (localId: string) => void;
  onRetry?: (localId: string) => void;
  onRetryAllFailed?: () => void;
  onClearDone: () => void;
}

export function UploadQueue({
  tasks,
  onPause,
  onResume,
  onCancel,
  onRetry,
  onRetryAllFailed,
  onClearDone,
}: Props) {
  // On phones the expanded queue covers most of the screen, so start minimized as a compact bar.
  const [collapsed, setCollapsed] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(max-width: 599.95px)').matches
  );

  if (tasks.length === 0) return null;

  const activeCount = tasks.filter(
    (t) => t.status === 'uploading' || t.status === 'hashing' || t.status === 'pending'
  ).length;
  const failedCount = tasks.filter((t) => t.status === 'error').length;
  const hasFinished = tasks.some(
    (t) => t.status === 'done' || t.status === 'error' || t.status === 'canceled'
  );

  return (
    <Paper
      variant="outlined"
      sx={{
        position: 'fixed',
        right: { xs: 12, sm: 24 },
        bottom: { xs: 12, sm: 24 },
        zIndex: 1200,
        width: { xs: 'calc(100vw - 24px)', sm: 420 },
        borderRadius: 3,
        overflow: 'hidden',
        boxShadow: (theme) =>
          theme.palette.mode === 'dark'
            ? '0 12px 36px rgba(0,0,0,0.55)'
            : '0 12px 36px rgba(15,23,42,0.14)',
      }}
    >
      <Box
        onClick={() => setCollapsed((c) => !c)}
        sx={{
          px: 2,
          py: 1.25,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          cursor: 'pointer',
          bgcolor: (theme) =>
            theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.03)' : 'rgba(15,23,42,0.02)',
        }}
      >
        <Stack direction="row" spacing={1.25} sx={{ alignItems: 'center' }}>
          <Badge badgeContent={activeCount} color="primary" invisible={activeCount === 0}>
            <CloudUploadOutlinedIcon fontSize="small" color="primary" />
          </Badge>
          <Typography variant="subtitle2">
            传输队列 ({tasks.length})
          </Typography>
        </Stack>

        <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
          {failedCount > 0 && onRetryAllFailed && (
            <Button
              size="small"
              color="primary"
              startIcon={<ReplayIcon sx={{ fontSize: 16 }} />}
              onClick={(e) => {
                e.stopPropagation();
                onRetryAllFailed();
              }}
              sx={{ py: 0.25, px: 1, fontSize: '0.75rem', minWidth: 'auto' }}
            >
              重试失败任务 ({failedCount})
            </Button>
          )}
          {hasFinished && (
            <Tooltip title="清除已完成/失败项">
              <IconButton
                size="small"
                onClick={(e) => {
                  e.stopPropagation();
                  onClearDone();
                }}
              >
                <DeleteSweepOutlinedIcon fontSize="small" />
              </IconButton>
            </Tooltip>
          )}
          <IconButton size="small">
            {collapsed ? <ExpandLessIcon fontSize="small" /> : <ExpandMoreIcon fontSize="small" />}
          </IconButton>
        </Stack>
      </Box>

      <Collapse in={!collapsed}>
        <Divider />
        <Box sx={{ maxHeight: { xs: '45vh', sm: 340 }, overflowY: 'auto' }}>
          {tasks.map((task, idx) => {
            const pct =
              task.totalSize > 0
                ? Math.min(100, Math.round((task.uploadedBytes / task.totalSize) * 100))
                : task.status === 'done'
                  ? 100
                  : 0;
            const barColor =
              task.status === 'error'
                ? 'error'
                : task.status === 'done'
                  ? 'success'
                  : task.status === 'paused'
                    ? 'warning'
                    : 'primary';

            return (
              <Box key={task.localId}>
                {idx > 0 && <Divider />}
                <Box sx={{ px: 2, py: 1.5 }}>
                  <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center', justifyContent: 'space-between' }}>
                    <Typography variant="body2" noWrap sx={{ flex: 1, fontWeight: 600 }}>
                      {task.fileName}
                    </Typography>
                    {task.instant && task.status === 'done' && (
                      <Chip
                        size="small"
                        label="秒传"
                        color="success"
                        sx={{ height: 20, fontSize: '0.68rem', fontWeight: 600 }}
                      />
                    )}
                    <Chip
                      size="small"
                      label={String(task.driver).toUpperCase()}
                      variant="outlined"
                      sx={{ height: 20, fontSize: '0.68rem' }}
                    />
                    {task.status === 'done' && (
                      <CheckCircleOutlineIcon color="success" sx={{ fontSize: 18 }} />
                    )}
                    {task.status === 'error' && (
                      <ErrorOutlineIcon color="error" sx={{ fontSize: 18 }} />
                    )}
                    {(task.status === 'uploading' || task.status === 'hashing' || task.status === 'pending') && onPause && (
                      <Tooltip title="暂停上传（保留断点）">
                        <IconButton size="small" color="warning" onClick={() => onPause(task.localId)}>
                          <PauseCircleOutlineIcon sx={{ fontSize: 18 }} />
                        </IconButton>
                      </Tooltip>
                    )}
                    {task.status === 'paused' && onResume && (
                      <Tooltip title="继续上传（断点续传）">
                        <IconButton size="small" color="primary" onClick={() => onResume(task.localId)}>
                          <PlayCircleOutlineIcon sx={{ fontSize: 18 }} />
                        </IconButton>
                      </Tooltip>
                    )}
                    {(task.status === 'uploading' || task.status === 'hashing' || task.status === 'pending' || task.status === 'paused') && (
                      <Tooltip title="取消并清理">
                        <IconButton size="small" color="error" onClick={() => onCancel(task.localId)}>
                          <CancelOutlinedIcon sx={{ fontSize: 18 }} />
                        </IconButton>
                      </Tooltip>
                    )}
                    {(task.status === 'error' || task.status === 'canceled') && onRetry && (
                      <Tooltip title="重试上传">
                        <IconButton size="small" color="primary" onClick={() => onRetry(task.localId)}>
                          <ReplayIcon sx={{ fontSize: 18 }} />
                        </IconButton>
                      </Tooltip>
                    )}
                  </Stack>

                  <Box sx={{ mt: 1 }}>
                    <LinearProgress
                      variant="determinate"
                      value={pct}
                      color={barColor}
                      sx={{ height: 6 }}
                    />
                  </Box>

                  <Stack
                    direction="row"
                    sx={{ mt: 0.75, alignItems: 'center', justifyContent: 'space-between', gap: 1 }}
                  >
                    <Typography
                      variant="caption"
                      color={task.status === 'error' ? 'error.main' : 'text.secondary'}
                      noWrap
                      sx={{ maxWidth: 245 }}
                      title={task.message || task.status}
                    >
                      {task.message || task.status}
                    </Typography>
                    <Typography variant="caption" color="text.secondary" sx={{ flexShrink: 0 }}>
                      {task.status === 'hashing'
                        ? `校验 ${pct}%`
                        : `${formatBytes(task.uploadedBytes)} / ${formatBytes(task.totalSize)} (${pct}%)`}
                    </Typography>
                  </Stack>
                </Box>
              </Box>
            );
          })}
        </Box>
      </Collapse>
    </Paper>
  );
}
