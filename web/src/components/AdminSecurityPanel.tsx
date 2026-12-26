import { startRegistration } from '@simplewebauthn/browser';
import type { PasskeyItem, SecurityStatus } from '@shared/types';
import AddIcon from '@mui/icons-material/Add';
import CheckCircleOutlineIcon from '@mui/icons-material/CheckCircleOutlined';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutlined';
import EditOutlinedIcon from '@mui/icons-material/EditOutlined';
import FingerprintIcon from '@mui/icons-material/Fingerprint';
import KeyOutlinedIcon from '@mui/icons-material/KeyOutlined';
import SecurityOutlinedIcon from '@mui/icons-material/SecurityOutlined';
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
import Divider from '@mui/material/Divider';
import IconButton from '@mui/material/IconButton';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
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
import { QrCodeImage } from './QrCodeImage';

interface Props {
  onNotify: (msg: string) => void;
}

export function AdminSecurityPanel({ onNotify }: Props) {
  const [status, setStatus] = useState<SecurityStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // TOTP Setup
  const [setupData, setSetupData] = useState<{
    secret: string;
    otpauthUri: string;
    setupToken: string;
  } | null>(null);
  const [verifyCode, setVerifyCode] = useState('');
  const [enablingTotp, setEnablingTotp] = useState(false);
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);

  // TOTP Disable
  const [disableOpen, setDisableOpen] = useState(false);
  const [disablePassword, setDisablePassword] = useState('');
  const [disableCode, setDisableCode] = useState('');
  const [disablingTotp, setDisablingTotp] = useState(false);

  // Passkey register & rename
  const [newPasskeyName, setNewPasskeyName] = useState('');
  const [registeringPasskey, setRegisteringPasskey] = useState(false);
  const [renameTarget, setRenameTarget] = useState<PasskeyItem | null>(null);
  const [renameValue, setRenameValue] = useState('');

  const loadStatus = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await api.security.status();
      setStatus(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载安全状态失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const handleStartTotpSetup = async () => {
    setError('');
    try {
      const res = await api.security.totpSetup();
      setSetupData(res);
      setVerifyCode('');
    } catch (err) {
      setError(err instanceof Error ? err.message : '初始化 TOTP 失败');
    }
  };

  const handleEnableTotp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!setupData || !verifyCode.trim()) return;
    setEnablingTotp(true);
    setError('');
    try {
      const res = await api.security.totpEnable(setupData.setupToken, verifyCode.trim());
      setSetupData(null);
      setRecoveryCodes(res.recoveryCodes);
      onNotify('TOTP 两步验证已开启');
      await loadStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : '启用 TOTP 失败');
    } finally {
      setEnablingTotp(false);
    }
  };

  const handleDisableTotp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!disablePassword || !disableCode.trim()) return;
    setDisablingTotp(true);
    setError('');
    try {
      await api.security.totpDisable(disablePassword, disableCode.trim());
      setDisableOpen(false);
      setDisablePassword('');
      setDisableCode('');
      onNotify('TOTP 两步验证已停用');
      await loadStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : '停用 TOTP 失败');
    } finally {
      setDisablingTotp(false);
    }
  };

  const handleRegisterPasskey = async () => {
    setRegisteringPasskey(true);
    setError('');
    try {
      const { challengeId, options } = await api.security.passkeyRegisterOptions();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const attResp = await startRegistration({ optionsJSON: options as any });
      const name = newPasskeyName.trim() || '我的 Passkey 设备';
      await api.security.passkeyRegisterVerify(challengeId, name, attResp);
      setNewPasskeyName('');
      onNotify('通行密钥已绑定');
      await loadStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Passkey 注册失败');
    } finally {
      setRegisteringPasskey(false);
    }
  };

  const handleRenamePasskey = async () => {
    if (!renameTarget || !renameValue.trim()) return;
    try {
      await api.security.passkeyRename(renameTarget.id, renameValue.trim());
      setRenameTarget(null);
      onNotify('已重命名通行密钥');
      await loadStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : '重命名失败');
    }
  };

  const handleDeletePasskey = async (pk: PasskeyItem) => {
    if (!window.confirm(`确定要删除通行密钥「${pk.name}」吗？`)) return;
    try {
      await api.security.passkeyDelete(pk.id);
      onNotify('已删除通行密钥');
      await loadStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除失败');
    }
  };

  if (loading && !status) {
    return (
      <Box sx={{ py: 6, display: 'flex', justifyContent: 'center' }}>
        <CircularProgress size={28} />
      </Box>
    );
  }

  return (
    <Stack spacing={3}>
      {error && <Alert severity="error">{error}</Alert>}

      <Alert severity="info" variant="outlined">
        下载限流按服务端签名区分：站长本人下载单 IP 最多 128 路并发、每分钟 4800 次请求；分享访客默认单 IP 最多 32 路并发（可在「存储与分流策略」调整为 1–128），每分钟请求上限为并发数 × 240。/d/ 与 /d/chunk 的 GET、Range、HEAD 以及熔断 503 计入每日 Worker 请求；OPTIONS、健康检查和未匹配的 /d/ 404 不计入。下载计数每 10 次合并写入 D1，空闲后约 2.5 秒再刷出最后一批。计数写入失败时仅分享下载和公开接口返回 503。分享下载在总量 50,000 次时先暂停；公开 API 在 70,000 次熔断；站长已签名下载保留到 80,000 次；达到 90,000 次后仅保留登录、会话检查与健康检查。以上阈值均低于 Cloudflare 免费版每天 100,000 次。
      </Alert>

      {/* TOTP 2FA Section */}
      <Card variant="outlined" sx={{ borderRadius: 2.5 }}>
        <CardContent>
          <Stack spacing={2}>
            <Stack
              direction={{ xs: 'column', sm: 'row' }}
              spacing={1.5}
             sx={{ alignItems: { xs: 'flex-start', sm: 'center' }, justifyContent: 'space-between' }}>
              <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center' }}>
                <SecurityOutlinedIcon color="primary" />
                <Box>
                  <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                    <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
                      TOTP 两步验证（2FA）
                    </Typography>
                    <Chip
                      size="small"
                      label={status?.totpEnabled ? '已开启' : '未开启'}
                      color={status?.totpEnabled ? 'success' : 'default'}
                      variant={status?.totpEnabled ? 'filled' : 'outlined'}
                    />
                  </Stack>
                  <Typography variant="body2" color="text.secondary">
                    使用 Google Authenticator、1Password、Bitwarden 等认证器保护管理员登录（RFC 6238）
                  </Typography>
                </Box>
              </Stack>

              {status?.totpEnabled ? (
                <Button
                  variant="outlined"
                  color="error"
                  size="small"
                  onClick={() => setDisableOpen(true)}
                >
                  停用两步验证
                </Button>
              ) : (
                <Button
                  variant="contained"
                  size="small"
                  startIcon={<KeyOutlinedIcon />}
                  onClick={handleStartTotpSetup}
                >
                  开启两步验证
                </Button>
              )}
            </Stack>

            {status?.totpEnabled && (
              <Alert severity="success" icon={<CheckCircleOutlineIcon />} variant="outlined">
                两步验证已于{' '}
                {status.totpEnabledAt
                  ? new Date(status.totpEnabledAt).toLocaleString()
                  : '此前'}{' '}
                启用，当前剩余可用一次性恢复码：<strong>{status.remainingRecoveryCodes}</strong> 个。
              </Alert>
            )}
          </Stack>
        </CardContent>
      </Card>

      {/* Passkey Section */}
      <Card variant="outlined" sx={{ borderRadius: 2.5 }}>
        <CardContent>
          <Stack spacing={2}>
            <Stack
              direction={{ xs: 'column', sm: 'row' }}
              spacing={1.5}
             sx={{ alignItems: { xs: 'flex-start', sm: 'center' }, justifyContent: 'space-between' }}>
              <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center' }}>
                <FingerprintIcon color="primary" />
                <Box>
                  <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
                    Passkey 通行密钥（WebAuthn）
                  </Typography>
                  <Typography variant="body2" color="text.secondary">
                    使用指纹、面容或硬件安全密钥无密码登录（当前 RP ID: {status?.webauthnRpId}）
                  </Typography>
                </Box>
              </Stack>

              <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                <TextField
                  size="small"
                  placeholder="设备名称（如 MacBook）"
                  value={newPasskeyName}
                  onChange={(e) => setNewPasskeyName(e.target.value)}
                  sx={{ width: 190 }}
                />
                <Button
                  variant="contained"
                  size="small"
                  startIcon={<AddIcon />}
                  onClick={handleRegisterPasskey}
                  disabled={registeringPasskey}
                >
                  {registeringPasskey ? '注册中...' : '添加 Passkey'}
                </Button>
              </Stack>
            </Stack>

            <Divider />

            {/* Mobile: stacked list instead of a wide table whose headers wrap */}
            <Stack spacing={1} sx={{ display: { xs: 'flex', sm: 'none' } }} data-testid="passkey-mobile-list">
              {!status || status.passkeys.length === 0 ? (
                <Paper variant="outlined" sx={{ borderRadius: 1.5, py: 3, textAlign: 'center' }}>
                  <Typography variant="body2" color="text.secondary">
                    尚未绑定 Passkey，点击上方按钮添加
                  </Typography>
                </Paper>
              ) : (
                status.passkeys.map((pk) => (
                  <Paper key={pk.id} variant="outlined" sx={{ borderRadius: 1.5, p: 1.25 }}>
                    <Stack direction="row" spacing={1} sx={{ alignItems: 'center', minWidth: 0 }}>
                      <Box sx={{ flex: 1, minWidth: 0 }}>
                        <Typography variant="body2" sx={{ fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={pk.name}>
                          {pk.name}
                        </Typography>
                        <Stack direction="row" spacing={0.75} useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap', mt: 0.5 }}>
                          <Chip
                            size="small"
                            label={pk.backedUp ? '云同步密钥' : pk.deviceType || '单设备'}
                            variant="outlined"
                          />
                        </Stack>
                        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.5 }}>
                          创建：{new Date(pk.createdAt).toLocaleString()}
                        </Typography>
                        <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                          最近使用：{pk.lastUsedAt ? new Date(pk.lastUsedAt).toLocaleString() : '从未使用'}
                        </Typography>
                      </Box>
                      <Tooltip title="重命名">
                        <IconButton
                          size="small"
                          onClick={() => {
                            setRenameTarget(pk);
                            setRenameValue(pk.name);
                          }}
                        >
                          <EditOutlinedIcon fontSize="small" />
                        </IconButton>
                      </Tooltip>
                      <Tooltip title="删除">
                        <IconButton size="small" color="error" onClick={() => handleDeletePasskey(pk)}>
                          <DeleteOutlineIcon fontSize="small" />
                        </IconButton>
                      </Tooltip>
                    </Stack>
                  </Paper>
                ))
              )}
            </Stack>

            <TableContainer component={Paper} variant="outlined" sx={{ borderRadius: 1.5, display: { xs: 'none', sm: 'block' } }}>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>名称</TableCell>
                    <TableCell width={130}>设备类型</TableCell>
                    <TableCell width={160}>创建时间</TableCell>
                    <TableCell width={160}>最近使用</TableCell>
                    <TableCell width={100} align="right">
                      操作
                    </TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {!status || status.passkeys.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={5} align="center" sx={{ py: 3 }}>
                        <Typography variant="body2" color="text.secondary">
                          尚未绑定 Passkey，点击上方按钮添加
                        </Typography>
                      </TableCell>
                    </TableRow>
                  ) : (
                    status.passkeys.map((pk) => (
                      <TableRow key={pk.id} hover>
                        <TableCell>
                          <Typography variant="body2" sx={{ fontWeight: 500 }}>
                            {pk.name}
                          </Typography>
                        </TableCell>
                        <TableCell>
                          <Chip
                            size="small"
                            label={pk.backedUp ? '云同步密钥' : pk.deviceType || '单设备'}
                            variant="outlined"
                          />
                        </TableCell>
                        <TableCell>
                          <Typography variant="caption" color="text.secondary">
                            {new Date(pk.createdAt).toLocaleString()}
                          </Typography>
                        </TableCell>
                        <TableCell>
                          <Typography variant="caption" color="text.secondary">
                            {pk.lastUsedAt ? new Date(pk.lastUsedAt).toLocaleString() : '从未使用'}
                          </Typography>
                        </TableCell>
                        <TableCell align="right">
                          <Tooltip title="重命名">
                            <IconButton
                              size="small"
                              onClick={() => {
                                setRenameTarget(pk);
                                setRenameValue(pk.name);
                              }}
                            >
                              <EditOutlinedIcon fontSize="small" />
                            </IconButton>
                          </Tooltip>
                          <Tooltip title="删除">
                            <IconButton
                              size="small"
                              color="error"
                              onClick={() => handleDeletePasskey(pk)}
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

      {/* TOTP Setup Dialog */}
      <Dialog open={Boolean(setupData)} onClose={() => setSetupData(null)} maxWidth="xs" fullWidth>
        <form onSubmit={handleEnableTotp}>
          <DialogTitle>绑定 TOTP 两步验证</DialogTitle>
          <DialogContent>
            {setupData && (
              <Stack spacing={2} sx={{ alignItems: 'center',  pt: 1 }}>
                <Typography variant="body2" color="text.secondary" sx={{ textAlign: 'center' }}>
                  请使用身份验证器 App 扫描下方二维码，或手动输入密钥：
                </Typography>
                <QrCodeImage value={setupData.otpauthUri} size={184} alt="TOTP 二维码" />
                <TextField
                  label="手动输入密钥（Base32）"
                  value={setupData.secret}
                  size="small"
                  fullWidth
                  slotProps={{ input: { readOnly: true } }}
                />
                <TextField
                  label="输入 6 位动态验证码以完成启用"
                  placeholder="例如 123456"
                  value={verifyCode}
                  onChange={(e) => setVerifyCode(e.target.value)}
                  size="small"
                  fullWidth
                  autoFocus
                  slotProps={{ htmlInput: { maxLength: 6 } }}
                />
              </Stack>
            )}
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setSetupData(null)} color="inherit">
              取消
            </Button>
            <Button
              type="submit"
              variant="contained"
              disabled={enablingTotp || verifyCode.trim().length < 6}
            >
              {enablingTotp ? '验证中...' : '验证并开启'}
            </Button>
          </DialogActions>
        </form>
      </Dialog>

      {/* One-time Recovery Codes Dialog */}
      <Dialog
        open={Boolean(recoveryCodes)}
        onClose={() => setRecoveryCodes(null)}
        maxWidth="xs"
        fullWidth
      >
        <DialogTitle>请妥善保存一次性恢复码</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ pt: 0.5 }}>
            <Alert severity="warning">
              以下 10 个恢复码<strong>仅显示一次</strong>，每个恢复码仅可使用一次。当丢失认证器设备时可用于应急登录。
            </Alert>
            <Paper variant="outlined" sx={{ p: 2, bgcolor: 'action.hover', borderRadius: 2 }}>
              <Box
                sx={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(2, 1fr)',
                  gap: 1,
                  fontFamily: 'monospace',
                  fontSize: 14,
                  fontWeight: 600,
                }}
              >
                {recoveryCodes?.map((c) => (
                  <Box key={c}>{c}</Box>
                ))}
              </Box>
            </Paper>
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button
            startIcon={<ContentCopyIcon />}
            onClick={async () => {
              if (!recoveryCodes) return;
              await navigator.clipboard.writeText(recoveryCodes.join('\n')).catch(() => {});
              onNotify('已复制全部恢复码');
            }}
          >
            复制全部
          </Button>
          <Button variant="contained" onClick={() => setRecoveryCodes(null)}>
            我已妥善保存
          </Button>
        </DialogActions>
      </Dialog>

      {/* TOTP Disable Dialog */}
      <Dialog open={disableOpen} onClose={() => setDisableOpen(false)} maxWidth="xs" fullWidth>
        <form onSubmit={handleDisableTotp}>
          <DialogTitle>停用 TOTP 两步验证</DialogTitle>
          <DialogContent>
            <Stack spacing={2} sx={{ pt: 1 }}>
              <Typography variant="body2" color="text.secondary">
                请输入管理员密码及当前动态验证码（或恢复码）以确认停用。
              </Typography>
              <TextField
                label="管理员密码"
                type="password"
                size="small"
                fullWidth
                value={disablePassword}
                onChange={(e) => setDisablePassword(e.target.value)}
              />
              <TextField
                label="动态验证码 / 恢复码"
                size="small"
                fullWidth
                value={disableCode}
                onChange={(e) => setDisableCode(e.target.value)}
              />
            </Stack>
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setDisableOpen(false)} color="inherit">
              取消
            </Button>
            <Button type="submit" variant="contained" color="error" disabled={disablingTotp}>
              {disablingTotp ? '处理中...' : '确认停用'}
            </Button>
          </DialogActions>
        </form>
      </Dialog>

      {/* Rename Passkey Dialog */}
      <Dialog open={Boolean(renameTarget)} onClose={() => setRenameTarget(null)} maxWidth="xs" fullWidth>
        <DialogTitle>重命名通行密钥</DialogTitle>
        <DialogContent>
          <TextField
            label="名称"
            size="small"
            fullWidth
            sx={{ mt: 1 }}
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setRenameTarget(null)} color="inherit">
            取消
          </Button>
          <Button variant="contained" onClick={handleRenamePasskey}>
            保存
          </Button>
        </DialogActions>
      </Dialog>
    </Stack>
  );
}
