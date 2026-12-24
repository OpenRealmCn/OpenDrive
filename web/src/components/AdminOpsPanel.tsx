import { DEFAULT_ALERT_CONFIG, type AlertConfig, type BackupItem } from '@shared/types';
import BackupOutlinedIcon from '@mui/icons-material/BackupOutlined';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutlined';
import DownloadOutlinedIcon from '@mui/icons-material/DownloadOutlined';
import NotificationsActiveOutlinedIcon from '@mui/icons-material/NotificationsActiveOutlined';
import RestoreIcon from '@mui/icons-material/Restore';
import SaveOutlinedIcon from '@mui/icons-material/SaveOutlined';
import SendOutlinedIcon from '@mui/icons-material/SendOutlined';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import CircularProgress from '@mui/material/CircularProgress';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import Divider from '@mui/material/Divider';
import FormControlLabel from '@mui/material/FormControlLabel';
import IconButton from '@mui/material/IconButton';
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

interface Props {
  onNotify: (msg: string) => void;
}

export function AdminOpsPanel({ onNotify }: Props) {
  const [backups, setBackups] = useState<BackupItem[]>([]);
  const [retentionCount, setRetentionCount] = useState(14);
  const [backingUp, setBackingUp] = useState(false);
  const [restoreTarget, setRestoreTarget] = useState<BackupItem | null>(null);
  const [restoreConfirmText, setRestoreConfirmText] = useState('');
  const [restoring, setRestoring] = useState(false);

  const [alertCfg, setAlertCfg] = useState<AlertConfig>(DEFAULT_ALERT_CONFIG);
  const [hasBotToken, setHasBotToken] = useState(false);
  const [savingAlerts, setSavingAlerts] = useState(false);
  const [sendingTest, setSendingTest] = useState(false);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [bRes, aRes] = await Promise.all([api.backups.list(), api.alerts.getConfig()]);
      setBackups(bRes.backups);
      setRetentionCount(bRes.retentionCount);
      setAlertCfg(aRes.config);
      setHasBotToken(aRes.hasBotToken);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载运维配置失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleTriggerBackup = async () => {
    setBackingUp(true);
    setError('');
    try {
      const res = await api.backups.create();
      onNotify(`已创建备份：${res.backup.name}`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : '触发备份失败');
    } finally {
      setBackingUp(false);
    }
  };

  const handleSaveBackupRetention = async () => {
    try {
      const res = await api.backups.updateConfig(retentionCount);
      setRetentionCount(res.retentionCount);
      onNotify(`已保存备份保留份数（最近 ${res.retentionCount} 份）`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存保留份数失败');
    }
  };

  const handleRestore = async () => {
    if (!restoreTarget || restoreConfirmText !== 'RESTORE') return;
    setRestoring(true);
    setError('');
    try {
      const res = await api.backups.restore(restoreTarget.name);
      setRestoreTarget(null);
      setRestoreConfirmText('');
      onNotify(`已恢复备份（${res.restoredTables} 张表，${res.restoredRows} 条记录）`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : '恢复备份失败');
    } finally {
      setRestoring(false);
    }
  };

  const handleDeleteBackup = async (name: string) => {
    if (!window.confirm(`确定要删除备份文件 ${name} 吗？`)) return;
    try {
      await api.backups.delete(name);
      setBackups((prev) => prev.filter((b) => b.name !== name));
      onNotify('已删除备份');
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除备份失败');
    }
  };

  const handleSaveAlerts = async () => {
    setSavingAlerts(true);
    setError('');
    try {
      const res = await api.alerts.updateConfig(alertCfg);
      setAlertCfg(res.config);
      onNotify('告警通知配置已保存');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存告警配置失败');
    } finally {
      setSavingAlerts(false);
    }
  };

  const handleSendTest = async () => {
    setSendingTest(true);
    setError('');
    try {
      const res = await api.alerts.sendTest(alertCfg.chatId || undefined);
      onNotify(`测试通知已发送至 Chat ID: ${res.chatId}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '测试通知发送失败');
    } finally {
      setSendingTest(false);
    }
  };

  if (loading) {
    return (
      <Box sx={{ py: 6, display: 'flex', justifyContent: 'center' }}>
        <CircularProgress size={28} />
      </Box>
    );
  }

  return (
    <Stack spacing={3}>
      {error && <Alert severity="error">{error}</Alert>}

      {/* D1 Backups Card */}
      <Card variant="outlined" sx={{ borderRadius: 2.5 }}>
        <CardContent>
          <Stack spacing={2}>
            <Stack
              direction={{ xs: 'column', md: 'row' }}
              spacing={1.5}
             sx={{ alignItems: { xs: 'flex-start', md: 'center' }, justifyContent: 'space-between' }}>
              <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center' }}>
                <BackupOutlinedIcon color="primary" />
                <Box>
                  <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
                    数据库每日自动备份（D1 / SQLite → R2）
                  </Typography>
                  <Typography variant="body2" color="text.secondary">
                    每日北京时间 03:00 自动导出全库压缩快照（gzip JSON）至 backups/ 目录
                  </Typography>
                </Box>
              </Stack>

              <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
                <TextField
                  label="保留份数"
                  type="number"
                  size="small"
                  value={retentionCount}
                  onChange={(e) => setRetentionCount(Number(e.target.value))}
                  sx={{ width: 95 }}
                  slotProps={{ htmlInput: { min: 1, max: 365 } }}
                />
                <Button
                  size="small"
                  variant="outlined"
                  startIcon={<SaveOutlinedIcon />}
                  onClick={handleSaveBackupRetention}
                >
                  保存
                </Button>
                <Button
                  size="small"
                  variant="contained"
                  startIcon={<BackupOutlinedIcon />}
                  onClick={handleTriggerBackup}
                  disabled={backingUp}
                >
                  {backingUp ? '备份中...' : '立即备份'}
                </Button>
              </Stack>
            </Stack>

            <Divider />

            <TableContainer component={Paper} variant="outlined" sx={{ borderRadius: 1.5 }}>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>备份文件</TableCell>
                    <TableCell width={110}>大小</TableCell>
                    <TableCell width={110}>记录数</TableCell>
                    <TableCell width={170}>创建时间</TableCell>
                    <TableCell width={140} align="right">
                      操作
                    </TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {backups.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={5} align="center" sx={{ py: 3 }}>
                        <Typography variant="body2" color="text.secondary">
                          暂无备份文件，点击「立即备份」生成首份快照
                        </Typography>
                      </TableCell>
                    </TableRow>
                  ) : (
                    backups.map((b) => (
                      <TableRow key={b.name} hover>
                        <TableCell>
                          <Typography variant="body2" sx={{ fontFamily: 'monospace' }}>
                            {b.name}
                          </Typography>
                        </TableCell>
                        <TableCell>
                          <Typography variant="caption" color="text.secondary">
                            {formatBytes(b.size)}
                          </Typography>
                        </TableCell>
                        <TableCell>
                          <Typography variant="caption" color="text.secondary">
                            {b.rowCount !== undefined ? `${b.rowCount} 条` : '-'}
                          </Typography>
                        </TableCell>
                        <TableCell>
                          <Typography variant="caption" color="text.secondary">
                            {new Date(b.uploadedAt).toLocaleString()}
                          </Typography>
                        </TableCell>
                        <TableCell align="right">
                          <Tooltip title="下载备份">
                            <IconButton
                              size="small"
                              component="a"
                              href={api.backups.downloadUrl(b.name)}
                              download={b.name}
                            >
                              <DownloadOutlinedIcon fontSize="small" />
                            </IconButton>
                          </Tooltip>
                          <Tooltip title="恢复此备份">
                            <IconButton
                              size="small"
                              color="warning"
                              onClick={() => {
                                setRestoreTarget(b);
                                setRestoreConfirmText('');
                              }}
                            >
                              <RestoreIcon fontSize="small" />
                            </IconButton>
                          </Tooltip>
                          <Tooltip title="删除">
                            <IconButton
                              size="small"
                              color="error"
                              onClick={() => handleDeleteBackup(b.name)}
                            >
                              <DeleteOutlineIcon fontSize="small" />
                            </IconButton>
                          </Tooltip>
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </TableContainer>
          </Stack>
        </CardContent>
      </Card>

      {/* Telegram Alerts Card */}
      <Card variant="outlined" sx={{ borderRadius: 2.5 }}>
        <CardContent>
          <Stack spacing={2}>
            <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center' }}>
              <NotificationsActiveOutlinedIcon color="primary" />
              <Box>
                <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
                  Telegram 配额与安全告警通知
                </Typography>
                <Typography variant="body2" color="text.secondary">
                  当配额越过阈值、登录连续失败锁定或每日备份失败时通过 Telegram Bot 推送通知（同周期去重）
                </Typography>
              </Box>
            </Stack>

            {!hasBotToken && (
              <Alert severity="info">
                当前未检测到 TG_BOT_TOKEN，请先在环境变量中配置 Telegram Bot Token 后启用告警通知。
              </Alert>
            )}

            <FormControlLabel
              control={
                <Switch
                  checked={alertCfg.enabled}
                  onChange={(_e, v) => setAlertCfg((c) => ({ ...c, enabled: v }))}
                />
              }
              label="启用 Telegram 告警通知"
            />

            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
              <TextField
                label="通知 Chat ID（留空则默认发往 TG_CHANNEL_ID）"
                placeholder="例如个人 Chat ID 或频道 ID"
                size="small"
                fullWidth
                value={alertCfg.chatId}
                onChange={(e) => setAlertCfg((c) => ({ ...c, chatId: e.target.value }))}
              />
              <TextField
                label="配额预警阈值 (%)"
                type="number"
                size="small"
                sx={{ width: { xs: '100%', sm: 160 } }}
                value={alertCfg.quotaWarningPercent}
                onChange={(e) =>
                  setAlertCfg((c) => ({ ...c, quotaWarningPercent: Number(e.target.value) }))
                }
                slotProps={{ htmlInput: { min: 50, max: 98 } }}
              />
              <TextField
                label="严重告警阈值 (%)"
                type="number"
                size="small"
                sx={{ width: { xs: '100%', sm: 160 } }}
                value={alertCfg.quotaCriticalPercent}
                onChange={(e) =>
                  setAlertCfg((c) => ({ ...c, quotaCriticalPercent: Number(e.target.value) }))
                }
                slotProps={{ htmlInput: { min: 55, max: 100 } }}
              />
            </Stack>

            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
              <FormControlLabel
                control={
                  <Switch
                    checked={alertCfg.notifyLoginFailure}
                    onChange={(_e, v) => setAlertCfg((c) => ({ ...c, notifyLoginFailure: v }))}
                  />
                }
                label="登录连续失败/锁定时告警"
              />
              <FormControlLabel
                control={
                  <Switch
                    checked={alertCfg.notifyBackupFailure}
                    onChange={(_e, v) => setAlertCfg((c) => ({ ...c, notifyBackupFailure: v }))}
                  />
                }
                label="自动备份失败时告警"
              />
            </Stack>

            <Stack direction="row" spacing={1.5}>
              <Button
                variant="contained"
                startIcon={<SaveOutlinedIcon />}
                onClick={handleSaveAlerts}
                disabled={savingAlerts}
              >
                {savingAlerts ? '保存中...' : '保存告警设置'}
              </Button>
              <Button
                variant="outlined"
                startIcon={<SendOutlinedIcon />}
                onClick={handleSendTest}
                disabled={sendingTest || !hasBotToken}
              >
                {sendingTest ? '发送中...' : '发送测试通知'}
              </Button>
            </Stack>
          </Stack>
        </CardContent>
      </Card>

      {/* Restore Confirmation Dialog */}
      <Dialog open={Boolean(restoreTarget)} onClose={() => setRestoreTarget(null)} maxWidth="xs" fullWidth>
        <DialogTitle>确认恢复数据库备份</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ pt: 0.5 }}>
            <Alert severity="warning">
              恢复操作将在事务中覆盖当前数据库中的所有表数据！请确认目标备份：
              <strong> {restoreTarget?.name}</strong>
            </Alert>
            <TextField
              label="请输入 RESTORE 以确认恢复"
              size="small"
              fullWidth
              value={restoreConfirmText}
              onChange={(e) => setRestoreConfirmText(e.target.value)}
            />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setRestoreTarget(null)} color="inherit">
            取消
          </Button>
          <Button
            variant="contained"
            color="warning"
            disabled={restoring || restoreConfirmText !== 'RESTORE'}
            onClick={handleRestore}
          >
            {restoring ? '恢复中...' : '确认恢复'}
          </Button>
        </DialogActions>
      </Dialog>
    </Stack>
  );
}
