import { startAuthentication } from '@simplewebauthn/browser';
import ArrowBackIcon from '@mui/icons-material/ArrowBack';
import CloudOutlinedIcon from '@mui/icons-material/CloudOutlined';
import DarkModeOutlinedIcon from '@mui/icons-material/DarkModeOutlined';
import FingerprintIcon from '@mui/icons-material/Fingerprint';
import KeyOutlinedIcon from '@mui/icons-material/KeyOutlined';
import LightModeOutlinedIcon from '@mui/icons-material/LightModeOutlined';
import LockOutlinedIcon from '@mui/icons-material/LockOutlined';
import Visibility from '@mui/icons-material/Visibility';
import VisibilityOff from '@mui/icons-material/VisibilityOff';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Divider from '@mui/material/Divider';
import IconButton from '@mui/material/IconButton';
import InputAdornment from '@mui/material/InputAdornment';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import { alpha } from '@mui/material/styles';
import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { useAppTheme } from '../theme/ThemeContext';

interface Props {
  onSuccess: () => void;
}

export function Login({ onSuccess }: Props) {
  const { siteConfig, resolvedMode, toggleLightDark } = useAppTheme();
  const [password, setPassword] = useState('');
  const [showPwd, setShowPwd] = useState(false);
  const [pending2faToken, setPending2faToken] = useState<string | null>(null);
  const [totpCode, setTotpCode] = useState('');
  const [hasPasskeys, setHasPasskeys] = useState(false);
  const [loading, setLoading] = useState(false);
  const [passkeyLoading, setPasskeyLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api.auth
      .me()
      .then((res) => setHasPasskeys(Boolean(res.hasPasskeys)))
      .catch(() => {});
  }, []);

  const handlePasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password) return;
    setLoading(true);
    setError('');
    try {
      const res = await api.auth.login(password);
      if (res.requires2fa && res.pendingToken) {
        setPending2faToken(res.pendingToken);
        setTotpCode('');
      } else if (res.authenticated) {
        onSuccess();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '登录失败');
    } finally {
      setLoading(false);
    }
  };

  const handle2faSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pending2faToken || !totpCode.trim()) return;
    setLoading(true);
    setError('');
    try {
      await api.auth.login2fa(pending2faToken, totpCode.trim());
      onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : '两步验证失败');
    } finally {
      setLoading(false);
    }
  };

  const handlePasskeyLogin = async () => {
    setPasskeyLoading(true);
    setError('');
    try {
      const { challengeId, options } = await api.auth.passkeyOptions();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const authResp = await startAuthentication({ optionsJSON: options as any });
      await api.auth.passkeyVerify(challengeId, authResp);
      onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Passkey 登录失败');
    } finally {
      setPasskeyLoading(false);
    }
  };

  return (
    <Box
      sx={{
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        p: 2,
        position: 'relative',
        background: (t) =>
          t.palette.mode === 'dark'
            ? `radial-gradient(circle at 20% 20%, ${alpha(t.palette.primary.main, 0.16)}, transparent 45%), #121417`
            : `radial-gradient(circle at 20% 20%, ${alpha(t.palette.primary.main, 0.12)}, transparent 45%), #f5f7fa`,
      }}
    >
      <Tooltip title={resolvedMode === 'dark' ? '切换浅色模式' : '切换深色模式'}>
        <IconButton
          onClick={toggleLightDark}
          sx={{ position: 'absolute', top: 16, right: 16 }}
          color="inherit"
        >
          {resolvedMode === 'dark' ? <LightModeOutlinedIcon /> : <DarkModeOutlinedIcon />}
        </IconButton>
      </Tooltip>

      <Card sx={{ width: '100%', maxWidth: 400, borderRadius: 3 }}>
        <CardContent sx={{ p: 4 }}>
          <Stack spacing={2.5} sx={{ alignItems: 'center',  mb: 3 }}>
            <Box
              sx={{
                width: 52,
                height: 52,
                borderRadius: 3,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                bgcolor: (t) => alpha(t.palette.primary.main, 0.12),
                color: 'primary.main',
              }}
            >
              <CloudOutlinedIcon sx={{ fontSize: 30 }} />
            </Box>
            <Box sx={{ textAlign: 'center' }}>
              <Typography variant="h5" sx={{ fontWeight: 700 }}>
                {siteConfig.siteTitle || 'OpenDrive'}
              </Typography>
              <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                {pending2faToken ? '请输入两步验证动态码或一次性恢复码' : '管理员登录'}
              </Typography>
            </Box>
          </Stack>

          {pending2faToken ? (
            <form onSubmit={handle2faSubmit}>
              <Stack spacing={2}>
                <TextField
                  label="动态验证码 / 恢复码"
                  placeholder="6 位数字或 XXXX-XXXX"
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value)}
                  autoFocus
                  fullWidth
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
                  disabled={loading || !totpCode.trim()}
                >
                  {loading ? '验证中...' : '确认登录'}
                </Button>
                <Button
                  variant="text"
                  size="small"
                  startIcon={<ArrowBackIcon />}
                  onClick={() => {
                    setPending2faToken(null);
                    setTotpCode('');
                    setError('');
                  }}
                >
                  返回密码输入
                </Button>
              </Stack>
            </form>
          ) : (
            <form onSubmit={handlePasswordSubmit}>
              <Stack spacing={2}>
                <TextField
                  label="管理员密码"
                  type={showPwd ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoFocus
                  fullWidth
                  slotProps={{
                    input: {
                      startAdornment: (
                        <InputAdornment position="start">
                          <LockOutlinedIcon fontSize="small" color="action" />
                        </InputAdornment>
                      ),
                      endAdornment: (
                        <InputAdornment position="end">
                          <IconButton
                            size="small"
                            edge="end"
                            onClick={() => setShowPwd((v) => !v)}
                            aria-label="切换密码可见性"
                          >
                            {showPwd ? <VisibilityOff fontSize="small" /> : <Visibility fontSize="small" />}
                          </IconButton>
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
                  disabled={loading || !password}
                >
                  {loading ? '登录中...' : '登录'}
                </Button>

                {hasPasskeys && (
                  <>
                    <Divider sx={{ my: 0.5 }}>
                      <Typography variant="caption" color="text.secondary">
                        或
                      </Typography>
                    </Divider>
                    <Button
                      variant="outlined"
                      size="large"
                      fullWidth
                      startIcon={<FingerprintIcon />}
                      onClick={handlePasskeyLogin}
                      disabled={passkeyLoading}
                    >
                      {passkeyLoading ? '正在唤起 Passkey...' : '使用 Passkey 登录'}
                    </Button>
                  </>
                )}
              </Stack>
            </form>
          )}
        </CardContent>
      </Card>
    </Box>
  );
}
