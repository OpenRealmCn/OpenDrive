import { useCallback, useEffect, useState } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Checkbox from '@mui/material/Checkbox';
import Divider from '@mui/material/Divider';
import FormControlLabel from '@mui/material/FormControlLabel';
import MenuItem from '@mui/material/MenuItem';
import Stack from '@mui/material/Stack';
import Switch from '@mui/material/Switch';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import SaveOutlinedIcon from '@mui/icons-material/SaveOutlined';
import TuneIcon from '@mui/icons-material/Tune';
import { api } from '../api/client';

type ChoiceConfig = Awaited<ReturnType<typeof api.storagesUploadChoice.get>>;

/** 前端上传选择：全局开关 + 每条路由规则 / 每个存储实例的「前端可选」与展示名称。 */
export function AdminUploadChoiceCard({ onToast, refreshKey }: { onToast: (msg: string) => void; refreshKey?: number }) {
  const [cfg, setCfg] = useState<ChoiceConfig | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      setCfg(await api.storagesUploadChoice.get());
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载前端上传选择设置失败');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  if (!cfg) {
    return error ? <Alert severity="error">{error}</Alert> : null;
  }

  const setSettings = (patch: Partial<ChoiceConfig['settings']>) =>
    setCfg((c) => (c ? { ...c, settings: { ...c.settings, ...patch } } : c));
  const setInst = (id: string, patch: Partial<ChoiceConfig['instances'][number]>) =>
    setCfg((c) => (c ? { ...c, instances: c.instances.map((i) => (i.id === id ? { ...i, ...patch } : i)) } : c));
  const setRoute = (id: string, patch: Partial<ChoiceConfig['routes'][number]>) =>
    setCfg((c) => (c ? { ...c, routes: c.routes.map((r) => (r.id === id ? { ...r, ...patch } : r)) } : c));

  const defaultOptions: Array<{ value: string; label: string }> = [{ value: 'auto', label: '自动（按规则）' }];
  if (cfg.settings.allowRuleSelection) {
    for (const r of cfg.routes) {
      if (r.frontendSelectable && r.enabled) defaultOptions.push({ value: 'rule:' + r.id, label: '规则：' + (r.frontendLabel || r.name || '路由规则 #' + r.position) });
    }
  }
  if (cfg.settings.allowDriverSelection) {
    for (const i of cfg.instances) {
      if (i.frontendSelectable) defaultOptions.push({ value: 'storage:' + i.id, label: '驱动器：' + (i.frontendLabel || i.name) });
    }
  }
  const defaultValue = defaultOptions.some((o) => o.value === cfg.settings.defaultChoice) ? cfg.settings.defaultChoice : 'auto';

  const save = async () => {
    setSaving(true);
    try {
      await api.storagesUploadChoice.save({
        allowRuleSelection: cfg.settings.allowRuleSelection,
        allowDriverSelection: cfg.settings.allowDriverSelection,
        defaultChoice: defaultValue,
        instances: cfg.instances.map((i) => ({ id: i.id, frontendSelectable: i.frontendSelectable, frontendLabel: i.frontendLabel })),
        routes: cfg.routes.map((r) => ({
          id: r.id,
          frontendSelectable: r.frontendSelectable,
          frontendLabel: r.frontendLabel,
          frontendDescription: r.frontendDescription,
        })),
      });
      await load();
      onToast('前端上传选择设置已保存');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card variant="outlined" data-testid="upload-choice-settings">
      <CardContent>
        <Stack spacing={2}>
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
            <TuneIcon color="primary" />
            <Typography variant="h6" sx={{ fontWeight: 700 }}>
              前端上传选择
            </Typography>
          </Stack>
          <Typography variant="body2" color="text.secondary">
            控制上传者能否在网页上传与离线下载中自行选择路由规则或存储驱动器。两项均关闭时，上传始终按路由规则自动分流，与之前行为一致。
          </Typography>
          {error && <Alert severity="error">{error}</Alert>}

          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={{ xs: 0, sm: 3 }}>
            <FormControlLabel
              control={
                <Switch
                  checked={cfg.settings.allowRuleSelection}
                  onChange={(e) => setSettings({ allowRuleSelection: e.target.checked })}
                  slotProps={{ input: { 'aria-label': '允许上传时选择路由规则' } }}
                />
              }
              label="允许上传时选择路由规则"
            />
            <FormControlLabel
              control={
                <Switch
                  checked={cfg.settings.allowDriverSelection}
                  onChange={(e) => setSettings({ allowDriverSelection: e.target.checked })}
                  slotProps={{ input: { 'aria-label': '允许上传时选择存储驱动器' } }}
                />
              }
              label="允许上传时选择存储驱动器"
            />
          </Stack>

          <Divider />
          <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
            路由规则
          </Typography>
          {cfg.routes.length === 0 ? (
            <Typography variant="caption" color="text.secondary">
              尚未配置路由规则。可在下方「自动上传路由规则」中新增。
            </Typography>
          ) : (
            <Stack spacing={1.25}>
              {cfg.routes.map((r) => (
                <Stack key={r.id} direction={{ xs: 'column', md: 'row' }} spacing={1} sx={{ alignItems: { md: 'center' } }}>
                  <FormControlLabel
                    sx={{ minWidth: { md: 220 }, m: 0 }}
                    control={<Checkbox size="small" checked={r.frontendSelectable} onChange={(e) => setRoute(r.id, { frontendSelectable: e.target.checked })} />}
                    label={
                      <Typography variant="body2">
                        #{r.position} {r.name || '路由规则'}
                        {!r.enabled ? '（已停用）' : ''} · 前端可选
                      </Typography>
                    }
                  />
                  <TextField
                    size="small"
                    label="展示名称"
                    value={r.frontendLabel ?? ''}
                    onChange={(e) => setRoute(r.id, { frontendLabel: e.target.value })}
                    slotProps={{ htmlInput: { maxLength: 60 } }}
                    sx={{ flex: 1 }}
                  />
                  <TextField
                    size="small"
                    label="说明（展示给上传者）"
                    value={r.frontendDescription ?? ''}
                    onChange={(e) => setRoute(r.id, { frontendDescription: e.target.value })}
                    slotProps={{ htmlInput: { maxLength: 200 } }}
                    sx={{ flex: 2 }}
                  />
                </Stack>
              ))}
            </Stack>
          )}

          <Divider />
          <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
            存储驱动器
          </Typography>
          <Stack spacing={1.25}>
            {cfg.instances.map((i) => (
              <Stack key={i.id} direction={{ xs: 'column', md: 'row' }} spacing={1} sx={{ alignItems: { md: 'center' } }}>
                <FormControlLabel
                  sx={{ minWidth: { md: 220 }, m: 0 }}
                  control={<Checkbox size="small" checked={i.frontendSelectable} onChange={(e) => setInst(i.id, { frontendSelectable: e.target.checked })} />}
                  label={
                    <Typography variant="body2">
                      {i.name} · 前端可选
                    </Typography>
                  }
                />
                <TextField
                  size="small"
                  label="展示名称"
                  placeholder={i.name}
                  value={i.frontendLabel ?? ''}
                  onChange={(e) => setInst(i.id, { frontendLabel: e.target.value })}
                  slotProps={{ htmlInput: { maxLength: 60 } }}
                  sx={{ flex: 1 }}
                />
                <Box sx={{ flex: 2, display: { xs: 'none', md: 'block' } }} />
              </Stack>
            ))}
          </Stack>

          <Divider />
          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5} sx={{ alignItems: { sm: 'center' }, justifyContent: 'space-between' }}>
            <TextField
              select
              size="small"
              label="默认选择"
              value={defaultValue}
              onChange={(e) => setSettings({ defaultChoice: e.target.value })}
              helperText="上传者未选择或上次选择已不可用时使用；「自动」表示由路由规则决定"
              sx={{ minWidth: { sm: 280 }, width: { xs: '100%', sm: 'auto' } }}
            >
              {defaultOptions.map((o) => (
                <MenuItem key={o.value} value={o.value}>
                  {o.label}
                </MenuItem>
              ))}
            </TextField>
            <Button variant="contained" startIcon={<SaveOutlinedIcon />} disabled={saving} onClick={() => void save()}>
              保存前端选择设置
            </Button>
          </Stack>
        </Stack>
      </CardContent>
    </Card>
  );
}
