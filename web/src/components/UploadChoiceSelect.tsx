import { useCallback, useEffect, useMemo, useState } from 'react';
import Box from '@mui/material/Box';
import FormControl from '@mui/material/FormControl';
import ListSubheader from '@mui/material/ListSubheader';
import MenuItem from '@mui/material/MenuItem';
import Select from '@mui/material/Select';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import { api } from '../api/client';

export interface PublicUploadOption {
  value: string;
  kind: 'rule' | 'storage';
  id: string;
  label: string;
  description?: string;
  available: boolean;
  reason?: string;
  maxFileBytes?: number | null;
  driverType?: string;
}

export interface PublicUploadOptions {
  allowRuleSelection: boolean;
  allowDriverSelection: boolean;
  defaultChoice: string;
  options: PublicUploadOption[];
}

const STORAGE_KEY = 'opendrive.uploadChoice';

export function useUploadChoiceOptions() {
  const [data, setData] = useState<PublicUploadOptions | null>(null);
  const [choice, setChoiceState] = useState<string>('auto');

  const reload = useCallback(async () => {
    try {
      const res = await api.uploadOptions();
      setData(res);
      const allowed = new Set(res.options.map((o) => o.value));
      let remembered: string | null = null;
      try {
        remembered = localStorage.getItem(STORAGE_KEY);
      } catch {
        remembered = null;
      }
      if (remembered && (remembered === 'auto' || allowed.has(remembered))) {
        setChoiceState(remembered);
      } else if (res.defaultChoice && (res.defaultChoice === 'auto' || allowed.has(res.defaultChoice))) {
        setChoiceState(res.defaultChoice);
      } else {
        setChoiceState('auto');
      }
    } catch {
      setData(null);
      setChoiceState('auto');
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const setChoice = useCallback((v: string) => {
    setChoiceState(v);
    try {
      localStorage.setItem(STORAGE_KEY, v);
    } catch {
      // ignore storage failures (private mode)
    }
  }, []);

  const visible = Boolean(data && data.options.length > 0);
  return { data, choice: visible ? choice : 'auto', setChoice, visible, reload };
}

/** Request fields for a choice value ('auto' sends nothing so the server routes automatically). */
export function uploadChoiceFields(choice: string): { uploadChoice?: string } {
  return choice && choice !== 'auto' ? { uploadChoice: choice } : {};
}

function formatBytes(n: number): string {
  if (n >= 1024 * 1024 * 1024) return (n / (1024 * 1024 * 1024)).toFixed(1) + ' GiB';
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(0) + ' MiB';
  return n + ' B';
}

export function UploadChoiceSelect({
  data,
  choice,
  onChange,
  size = 'small',
}: {
  data: PublicUploadOptions | null;
  choice: string;
  onChange: (v: string) => void;
  size?: 'small' | 'medium';
}) {
  const rules = useMemo(() => data?.options.filter((o) => o.kind === 'rule') ?? [], [data]);
  const drivers = useMemo(() => data?.options.filter((o) => o.kind === 'storage') ?? [], [data]);
  if (!data || data.options.length === 0) return null;

  const items: React.ReactNode[] = [
    <MenuItem key="auto" value="auto">
      自动（按规则）
    </MenuItem>,
  ];
  if (rules.length > 0) {
    items.push(<ListSubheader key="h-rules">路由规则</ListSubheader>);
    for (const o of rules) {
      items.push(
        <MenuItem key={o.value} value={o.value} disabled={!o.available}>
          <Box sx={{ minWidth: 0 }}>
            <Typography variant="body2" noWrap>
              {o.label}
              {!o.available && o.reason ? `（不可用：${o.reason}）` : ''}
            </Typography>
            {o.description && (
              <Typography variant="caption" color="text.secondary" sx={{ display: 'block', whiteSpace: 'normal' }}>
                {o.description}
              </Typography>
            )}
          </Box>
        </MenuItem>
      );
    }
  }
  if (drivers.length > 0) {
    items.push(<ListSubheader key="h-drivers">存储驱动器</ListSubheader>);
    for (const o of drivers) {
      items.push(
        <MenuItem key={o.value} value={o.value} disabled={!o.available}>
          <Box sx={{ minWidth: 0 }}>
            <Typography variant="body2" noWrap>
              {o.label}
              {!o.available && o.reason ? `（不可用：${o.reason}）` : ''}
            </Typography>
            {typeof o.maxFileBytes === 'number' && (
              <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                单文件上限 {formatBytes(o.maxFileBytes)}
              </Typography>
            )}
          </Box>
        </MenuItem>
      );
    }
  }

  const selected = data.options.find((o) => o.value === choice);
  return (
    <FormControl size={size} sx={{ minWidth: 0, maxWidth: { xs: '100%', sm: 260 }, flex: { xs: '1 1 140px', sm: '0 1 auto' } }}>
      <Tooltip title={selected?.description || ''} disableHoverListener={!selected?.description}>
        <Select
          value={choice}
          onChange={(e) => onChange(String(e.target.value))}
          displayEmpty
          inputProps={{ 'aria-label': '上传目标' }}
          renderValue={(v) => {
            if (v === 'auto') return '自动（按规则）';
            const o = data.options.find((x) => x.value === v);
            return o ? o.label : '自动（按规则）';
          }}
          sx={{ height: 36, fontSize: '0.82rem', maxWidth: '100%' }}
        >
          {items}
        </Select>
      </Tooltip>
    </FormControl>
  );
}
