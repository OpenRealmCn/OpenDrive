import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import KeyOutlinedIcon from '@mui/icons-material/KeyOutlined';
import SaveOutlinedIcon from '@mui/icons-material/SaveOutlined';
import StorageOutlinedIcon from '@mui/icons-material/StorageOutlined';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Chip from '@mui/material/Chip';
import Divider from '@mui/material/Divider';
import FormControlLabel from '@mui/material/FormControlLabel';
import IconButton from '@mui/material/IconButton';
import Stack from '@mui/material/Stack';
import Switch from '@mui/material/Switch';
import Tab from '@mui/material/Tab';
import Tabs from '@mui/material/Tabs';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import type { WebDavConfig } from '@shared/types';
import { useEffect, useState } from 'react';
import { API_BASE, api } from '../api/client';

export function WebDavSettingsCard({
  onNotify,
}: {
  onNotify?: (msg: string) => void;
}) {
  const [config, setConfig] = useState<WebDavConfig | null>(null);
  const [username, setUsername] = useState('opendrive');
  const [enabled, setEnabled] = useState(false);
  const [readOnly, setReadOnly] = useState(false);
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [generatedPassword, setGeneratedPassword] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [guideTab, setGuideTab] = useState(0);

  const mountUrl = `${API_BASE || window.location.origin}/dav/`;

  useEffect(() => {
    let alive = true;
    api.webdav
      .getConfig()
      .then((res) => {
        if (!alive) return;
        setConfig(res);
        setUsername(res.username);
        setEnabled(res.enabled);
        setReadOnly(res.readOnly);
      })
      .catch((err) => {
        if (alive) setError(err instanceof Error ? err.message : '加载 WebDAV 配置失败');
      });
    return () => {
      alive = false;
    };
  }, []);

  const copyText = (text: string, label: string) => {
    void navigator.clipboard.writeText(text).then(() => {
      onNotify?.(`已复制${label}`);
    });
  };

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      const updated = await api.webdav.updateConfig({
        enabled,
        readOnly,
        username: username.trim() || 'opendrive',
      });
      setConfig(updated);
      setUsername(updated.username);
      onNotify?.('WebDAV 设置已保存');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存 WebDAV 配置失败');
    } finally {
      setSaving(false);
    }
  };

  const handleResetPassword = async () => {
    setResetting(true);
    setError(null);
    try {
      const res = await api.webdav.resetPassword();
      setConfig(res.config);
      setGeneratedPassword(res.password);
      onNotify?.('已生成新的 WebDAV 应用密码，请立即复制保存');
    } catch (err) {
      setError(err instanceof Error ? err.message : '重置密码失败');
    } finally {
      setResetting(false);
    }
  };

  return (
    <Card sx={{ mt: 2 }}>
      <CardContent>
        <Stack spacing={2.2}>
          <Stack
            direction="row"
            sx={{ alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 1 }}
          >
            <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
              <StorageOutlinedIcon color="primary" fontSize="small" />
              <Typography variant="h6">WebDAV 挂载</Typography>
              <Chip
                size="small"
                label={enabled ? (readOnly ? '已启用（只读）' : '已启用（读写）') : '未启用'}
                color={enabled ? 'success' : 'default'}
                variant="outlined"
              />
            </Stack>
            <Typography variant="caption" color="text.secondary">
              RFC 4918 Class 1 / 2 · 独立应用密码（HTTP Basic）
            </Typography>
          </Stack>

          {error && <Alert severity="error">{error}</Alert>}

          <TextField
            label="WebDAV 挂载地址"
            value={mountUrl}
            size="small"
            fullWidth
            slotProps={{
              input: {
                readOnly: true,
                endAdornment: (
                  <Tooltip title="复制挂载地址">
                    <IconButton size="small" onClick={() => copyText(mountUrl, 'WebDAV 地址')}>
                      <ContentCopyIcon fontSize="small" />
                    </IconButton>
                  </Tooltip>
                ),
              },
            }}
          />

          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2} sx={{ alignItems: 'center' }}>
            <TextField
              label="WebDAV 用户名"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              size="small"
              sx={{ minWidth: 220 }}
            />
            <FormControlLabel
              control={<Switch checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />}
              label="启用 WebDAV 接口"
            />
            <FormControlLabel
              control={<Switch checked={readOnly} onChange={(e) => setReadOnly(e.target.checked)} />}
              label="只读模式（禁止上传/修改/删除）"
            />
          </Stack>

          <Stack direction="row" spacing={1.5} sx={{ flexWrap: 'wrap', alignItems: 'center' }}>
            <Button
              variant="contained"
              size="small"
              startIcon={<SaveOutlinedIcon />}
              disabled={saving}
              onClick={() => void handleSave()}
            >
              {saving ? '保存中...' : '保存 WebDAV 设置'}
            </Button>
            <Button
              variant="outlined"
              size="small"
              color="warning"
              startIcon={<KeyOutlinedIcon />}
              disabled={resetting}
              onClick={() => void handleResetPassword()}
            >
              {resetting
                ? '生成中...'
                : config?.hasPassword
                  ? '重置应用密码'
                  : '生成应用密码'}
            </Button>
            {config?.hasPassword && config.passwordUpdatedAt && (
              <Typography variant="caption" color="text.secondary">
                上次更新密码：{new Date(config.passwordUpdatedAt).toLocaleString('zh-CN')}
              </Typography>
            )}
          </Stack>

          {!config?.hasPassword && enabled && (
            <Alert severity="warning">
              已开启 WebDAV 但尚未生成应用密码，请先点击“生成应用密码”后方可连接。
            </Alert>
          )}

          {generatedPassword && (
            <Alert
              severity="success"
              action={
                <Button
                  color="inherit"
                  size="small"
                  startIcon={<ContentCopyIcon fontSize="small" />}
                  onClick={() => copyText(generatedPassword, 'WebDAV 应用密码')}
                >
                  复制密码
                </Button>
              }
            >
              <Typography variant="body2" sx={{ fontWeight: 600 }}>
                新生成的 WebDAV 应用密码（仅此一次显示，请立即妥善保存）：
              </Typography>
              <Box
                component="code"
                sx={{
                  display: 'inline-block',
                  mt: 0.5,
                  px: 1,
                  py: 0.4,
                  borderRadius: 1,
                  bgcolor: 'action.hover',
                  fontFamily: 'monospace',
                  fontSize: '0.92rem',
                  userSelect: 'all',
                }}
              >
                {generatedPassword}
              </Box>
            </Alert>
          )}

          <Alert severity="info">
            Cloudflare Workers 免费版单次请求体上限为 100 MB，通过 WebDAV 上传超过 100 MB
            的大文件可能失败；大文件建议使用网页端分片上传或 Docker 自部署模式。
          </Alert>

          <Divider />

          <Box>
            <Typography variant="subtitle2" sx={{ mb: 1 }}>
              客户端挂载说明
            </Typography>
            <Tabs
              value={guideTab}
              onChange={(_e, v: number) => setGuideTab(v)}
              variant="scrollable"
              scrollButtons="auto"
              sx={{ minHeight: 34, mb: 1.2 }}
            >
              <Tab label="Windows" sx={{ minHeight: 34, py: 0.5 }} />
              <Tab label="macOS" sx={{ minHeight: 34, py: 0.5 }} />
              <Tab label="RaiDrive" sx={{ minHeight: 34, py: 0.5 }} />
              <Tab label="rclone" sx={{ minHeight: 34, py: 0.5 }} />
              <Tab label="Infuse" sx={{ minHeight: 34, py: 0.5 }} />
            </Tabs>
            <Box
              sx={{
                p: 1.5,
                borderRadius: 1.5,
                bgcolor: 'action.hover',
                fontSize: '0.84rem',
                fontFamily: guideTab === 3 ? 'monospace' : 'inherit',
                whiteSpace: 'pre-wrap',
              }}
            >
              {guideTab === 0 &&
                `1. 打开“此电脑” → 顶部点击“映射网络驱动器”。\n2. 文件夹填入：${mountUrl}\n3. 勾选“使用其他凭据连接”，输入用户名（${username}）和上方生成的应用密码。\n提示：Windows 原生 WebClient 默认仅支持 HTTPS 且单文件下载上限约 50 MB，推荐配合 RaiDrive 使用。`}
              {guideTab === 1 &&
                `1. 打开“访达 (Finder)” → 菜单栏“前往” → “连接服务器”（快捷键 ⌘K）。\n2. 服务器地址填入：${mountUrl}\n3. 选择“注册用户”，填入用户名（${username}）和应用密码后点击连接。`}
              {guideTab === 2 &&
                `1. 打开 RaiDrive → 点击“添加” → 选择 NAS → WebDAV。\n2. 勾选 HTTPS，地址填写域名，路径填写 /dav/。\n3. 账号填写 ${username}，密码填写 WebDAV 应用密码，确定即可挂载为本地盘符。`}
              {guideTab === 3 &&
                `rclone config create opendrive webdav \\\n  url="${mountUrl}" \\\n  vendor=other \\\n  user="${username}" \\\n  pass="<应用密码>"\nrclone ls opendrive:`}
              {guideTab === 4 &&
                `1. 打开 Infuse → 新增文件来源 → 添加 WebDAV。\n2. 协议选择 WebDAV (HTTPS)，地址填写域名，路径填写 /dav/。\n3. 输入用户名（${username}）与应用密码，保存后即可直接拖动播放网盘视频。`}
            </Box>
          </Box>
        </Stack>
      </CardContent>
    </Card>
  );
}
