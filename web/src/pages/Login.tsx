import CloudOutlinedIcon from '@mui/icons-material/CloudOutlined';
import DarkModeOutlinedIcon from '@mui/icons-material/DarkModeOutlined';
import LightModeOutlinedIcon from '@mui/icons-material/LightModeOutlined';
import LockOutlinedIcon from '@mui/icons-material/LockOutlined';
import Visibility from '@mui/icons-material/Visibility';
import VisibilityOff from '@mui/icons-material/VisibilityOff';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import IconButton from '@mui/material/IconButton';
import InputAdornment from '@mui/material/InputAdornment';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import { alpha } from '@mui/material/styles';
import { useState } from 'react';
import { api } from '../api/client';
import { useAppTheme } from '../theme/ThemeContext';

interface Props {
  onSuccess: () => void;
}

export function Login({ onSuccess }: Props) {
  const { siteConfig, resolvedMode, toggleLightDark } = useAppTheme();
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password) return;
    setLoading(true);
    setError('');
    try {
      await api.auth.login(password);
      onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : '登录失败');
    } finally {
      setLoading(false);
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
            ? `radial-gradient(circle at 20% 20%, ${alpha(t.palette.primary.main, 0.14)}, transparent 50%), #121417`
            : `radial-gradient(circle at 20% 20%, ${alpha(t.palette.primary.main, 0.1)}, transparent 50%), #f5f7fa`,
      }}
    >
      <Tooltip title={resolvedMode === 'dark' ? '切换浅色模式' : '切换深色模式'}>
        <IconButton
          onClick={toggleLightDark}
          sx={{ position: 'absolute', top: 16, right: 16 }}
        >
          {resolvedMode === 'dark' ? <LightModeOutlinedIcon /> : <DarkModeOutlinedIcon />}
        </IconButton>
      </Tooltip>

      <Card sx={{ width: '100%', maxWidth: 400, p: { xs: 1, sm: 2 } }}>
        <CardContent>
          <Stack spacing={3}>
            <Stack spacing={1.25} sx={{ alignItems: 'center', textAlign: 'center' }}>
              <Box
                sx={{
                  width: 52,
                  height: 52,
                  borderRadius: 3,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  bgcolor: (t) => alpha(t.palette.primary.main, 0.14),
                  color: 'primary.main',
                }}
              >
                <CloudOutlinedIcon sx={{ fontSize: 30 }} />
              </Box>
              <Typography variant="h5">{siteConfig.siteTitle || 'OpenDrive'}</Typography>
              <Typography variant="body2" color="text.secondary">
                {siteConfig.siteAnnouncement || 'Cloudflare R2 + Telegram 私有个人网盘'}
              </Typography>
            </Stack>

            <form onSubmit={handleSubmit}>
              <Stack spacing={2}>
                <TextField
                  label="管理员密码"
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoFocus
                  fullWidth
                  placeholder="请输入管理员密码"
                  slotProps={{ input: {
                    startAdornment: (
                      <InputAdornment position="start">
                        <LockOutlinedIcon fontSize="small" color="action" />
                      </InputAdornment>
                    ),
                    endAdornment: (
                      <InputAdornment position="end">
                        <IconButton
                          edge="end"
                          size="small"
                          onClick={() => setShowPassword((s) => !s)}
                          aria-label="切换密码显示"
                        >
                          {showPassword ? <VisibilityOff fontSize="small" /> : <Visibility fontSize="small" />}
                        </IconButton>
                      </InputAdornment>
                    ),
                  } }}
                />

                {error && <Alert severity="error">{error}</Alert>}

                <Button
                  type="submit"
                  variant="contained"
                  size="large"
                  fullWidth
                  disabled={loading || !password}
                  sx={{ py: 1.2 }}
                >
                  {loading ? '正在验证...' : '登录网盘'}
                </Button>
              </Stack>
            </form>
          </Stack>
        </CardContent>
      </Card>
    </Box>
  );
}
