import type { AuditLogItem } from '@shared/types';
import DownloadOutlinedIcon from '@mui/icons-material/DownloadOutlined';
import RefreshIcon from '@mui/icons-material/Refresh';
import SaveOutlinedIcon from '@mui/icons-material/SaveOutlined';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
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
import Typography from '@mui/material/Typography';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client';

interface Props {
  onNotify: (msg: string) => void;
}

const ACTION_OPTIONS = [
  { value: '', label: '全部操作' },
  { value: 'auth.*', label: '认证与登录 (auth.*)' },
  { value: 'security.*', label: '安全配置 (security.*)' },
  { value: 'share.*', label: '分享操作 (share.*)' },
  { value: 'upload.complete', label: '上传完成' },
  { value: 'file.delete', label: '删除文件' },
  { value: 'folder.delete', label: '删除目录' },
  { value: 'settings.update', label: '修改系统设置' },
  { value: 'backup.*', label: '备份与恢复 (backup.*)' },
];

export function AdminAuditPanel({ onNotify }: Props) {
  const [items, setItems] = useState<AuditLogItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [retentionDays, setRetentionDays] = useState(90);
  const [actionFilter, setActionFilter] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const PAGE_LIMIT = 30;

  const loadLogs = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await api.audit.list({
        action: actionFilter || undefined,
        from: fromDate ? new Date(`${fromDate}T00:00:00`).toISOString() : undefined,
        to: toDate ? new Date(`${toDate}T23:59:59.999`).toISOString() : undefined,
        page,
        limit: PAGE_LIMIT,
      });
      setItems(res.items);
      setTotal(res.total);
      setRetentionDays(res.retentionDays);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载审计日志失败');
    } finally {
      setLoading(false);
    }
  }, [actionFilter, fromDate, toDate, page]);

  useEffect(() => {
    void loadLogs();
  }, [loadLogs]);

  const handleSaveRetention = async () => {
    try {
      const res = await api.audit.updateConfig(retentionDays);
      setRetentionDays(res.retentionDays);
      onNotify(`审计日志保留天数已更新为 ${res.retentionDays} 天`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存保留天数失败');
    }
  };

  const exportUrl = api.audit.exportUrl({
    action: actionFilter || undefined,
    from: fromDate ? new Date(`${fromDate}T00:00:00`).toISOString() : undefined,
    to: toDate ? new Date(`${toDate}T23:59:59.999`).toISOString() : undefined,
  });

  return (
    <Stack spacing={2}>
      <Stack
        direction={{ xs: 'column', md: 'row' }}
        spacing={1.5}
       sx={{ alignItems: { xs: 'flex-start', md: 'center' }, justifyContent: 'space-between' }}>
        <Box>
          <Typography variant="h6" sx={{ fontWeight: 700 }}>
            审计日志
          </Typography>
          <Typography variant="body2" color="text.secondary">
            记录登录、安全设置、文件变更、分享与备份等关键操作，共 {total} 条
          </Typography>
        </Box>
        <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
          <TextField
            label="保留天数"
            type="number"
            size="small"
            value={retentionDays}
            onChange={(e) => setRetentionDays(Number(e.target.value))}
            sx={{ width: 105 }}
            slotProps={{ htmlInput: { min: 1, max: 3650 } }}
          />
          <Button
            size="small"
            variant="outlined"
            startIcon={<SaveOutlinedIcon />}
            onClick={handleSaveRetention}
          >
            保存策略
          </Button>
          <Button
            size="small"
            variant="contained"
            startIcon={<DownloadOutlinedIcon />}
            component="a"
            href={exportUrl}
            download="opendrive-audit-logs.csv"
          >
            导出 CSV
          </Button>
        </Stack>
      </Stack>

      {/* Filters */}
      <Paper variant="outlined" sx={{ p: 1.5, borderRadius: 2 }}>
        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5} sx={{ alignItems: 'center' }}>
          <TextField
            select
            label="操作类型"
            size="small"
            value={actionFilter}
            onChange={(e) => {
              setActionFilter(e.target.value);
              setPage(1);
            }}
            sx={{ minWidth: 190 }}
          >
            {ACTION_OPTIONS.map((o) => (
              <MenuItem key={o.value} value={o.value}>
                {o.label}
              </MenuItem>
            ))}
          </TextField>
          <TextField
            label="开始日期"
            type="date"
            size="small"
            value={fromDate}
            onChange={(e) => {
              setFromDate(e.target.value);
              setPage(1);
            }}
            slotProps={{ inputLabel: { shrink: true } }}
          />
          <TextField
            label="结束日期"
            type="date"
            size="small"
            value={toDate}
            onChange={(e) => {
              setToDate(e.target.value);
              setPage(1);
            }}
            slotProps={{ inputLabel: { shrink: true } }}
          />
          <Button startIcon={<RefreshIcon />} onClick={loadLogs} disabled={loading} size="small">
            刷新
          </Button>
        </Stack>
      </Paper>

      {error && <Alert severity="error">{error}</Alert>}

      <TableContainer component={Paper} variant="outlined" sx={{ borderRadius: 2 }}>
        <Table size="small">
          <TableHead>
            <TableRow>
              <TableCell width={165}>时间</TableCell>
              <TableCell width={165}>操作</TableCell>
              <TableCell width={140}>目标</TableCell>
              <TableCell width={120}>IP</TableCell>
              <TableCell>详情</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {loading ? (
              <TableRow>
                <TableCell colSpan={5} align="center" sx={{ py: 4 }}>
                  <CircularProgress size={24} />
                </TableCell>
              </TableRow>
            ) : items.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5} align="center" sx={{ py: 4 }}>
                  <Typography variant="body2" color="text.secondary">
                    暂无符合条件的审计日志
                  </Typography>
                </TableCell>
              </TableRow>
            ) : (
              items.map((row) => (
                <TableRow key={row.id} hover>
                  <TableCell>
                    <Typography variant="caption" color="text.secondary">
                      {new Date(row.createdAt).toLocaleString()}
                    </Typography>
                  </TableCell>
                  <TableCell>
                    <Chip
                      size="small"
                      label={row.action}
                      color={
                        row.action.includes('fail') || row.action.includes('locked')
                          ? 'error'
                          : row.action.includes('delete')
                            ? 'warning'
                            : 'default'
                      }
                      variant="outlined"
                    />
                  </TableCell>
                  <TableCell>
                    <Typography variant="caption" sx={{ fontFamily: 'monospace' }}>
                      {row.target || '-'}
                    </Typography>
                  </TableCell>
                  <TableCell>
                    <Typography variant="caption" color="text.secondary">
                      {row.ip || '-'}
                    </Typography>
                  </TableCell>
                  <TableCell>
                    <Typography
                      variant="caption"
                      color="text.secondary"
                      sx={{ fontFamily: 'monospace', wordBreak: 'break-all' }}
                    >
                      {row.meta ? JSON.stringify(row.meta) : '-'}
                    </Typography>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </TableContainer>

      {total > PAGE_LIMIT && (
        <Box sx={{ display: 'flex', justifyContent: 'center' }}>
          <Pagination
            count={Math.ceil(total / PAGE_LIMIT)}
            page={page}
            onChange={(_e, p) => setPage(p)}
            color="primary"
            size="small"
          />
        </Box>
      )}
    </Stack>
  );
}
