import CheckIcon from '@mui/icons-material/Check';
import DnsOutlinedIcon from '@mui/icons-material/DnsOutlined';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import RefreshIcon from '@mui/icons-material/Refresh';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import Divider from '@mui/material/Divider';
import ListItemIcon from '@mui/material/ListItemIcon';
import ListItemText from '@mui/material/ListItemText';
import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import Typography from '@mui/material/Typography';
import { useState } from 'react';
import type { ProbedEndpoint } from '../api/client';

interface Props {
  endpoints: ProbedEndpoint[];
  selectedId: string;
  probing: boolean;
  onSelect: (id: string) => void;
  onReprobe: () => void;
  compact?: boolean;
}

function latencyColor(ep: ProbedEndpoint): 'success' | 'warning' | 'error' {
  if (!ep.healthy || ep.latencyMs === null) return 'error';
  if (ep.latencyMs < 350) return 'success';
  return 'warning';
}

export function EndpointStatusBar({
  endpoints,
  selectedId,
  probing,
  onSelect,
  onReprobe,
  compact = false,
}: Props) {
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null);
  const selected = endpoints.find((e) => e.id === selectedId) || endpoints[0];

  const latencyText = probing
    ? '测速中...'
    : !selected
      ? '无节点'
      : selected.healthy && selected.latencyMs !== null
        ? `${selected.latencyMs}ms`
        : '不可用';

  return (
    <>
      <Chip
        icon={<DnsOutlinedIcon sx={{ fontSize: 16 }} />}
        deleteIcon={<ExpandMoreIcon sx={{ fontSize: 16 }} />}
        onDelete={(e) => setAnchorEl(e.currentTarget.parentElement)}
        onClick={(e) => setAnchorEl(e.currentTarget)}
        variant="outlined"
        size="small"
        label={
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
            {!compact && (
              <Typography variant="caption" noWrap sx={{ maxWidth: 140, fontWeight: 600 }}>
                {selected ? selected.name : '下载节点'}
              </Typography>
            )}
            <Box
              component="span"
              sx={{
                width: 7,
                height: 7,
                borderRadius: '50%',
                bgcolor: selected
                  ? selected.healthy
                    ? selected.latencyMs !== null && selected.latencyMs < 350
                      ? 'success.main'
                      : 'warning.main'
                    : 'error.main'
                  : 'text.disabled',
              }}
            />
            <Typography
              variant="caption"
              color={selected ? `${latencyColor(selected)}.main` : 'text.secondary'}
              sx={{ fontWeight: 600, display: compact ? { xs: 'none', sm: 'block' } : 'block' }}
            >
              {latencyText}
            </Typography>
          </Box>
        }
        sx={{
          height: 32,
          borderRadius: '999px',
          cursor: 'pointer',
          px: 0.5,
          bgcolor: 'background.paper',
        }}
      />

      <Menu
        anchorEl={anchorEl}
        open={Boolean(anchorEl)}
        onClose={() => setAnchorEl(null)}
        slotProps={{ paper: { sx: { width: 300, borderRadius: 2.5, mt: 1 } } }}
      >
        <Box sx={{ px: 2, py: 1.25, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Typography variant="subtitle2">下载加速节点</Typography>
          <Button
            size="small"
            startIcon={<RefreshIcon sx={{ fontSize: 15 }} />}
            disabled={probing}
            onClick={() => onReprobe()}
            sx={{ minWidth: 0, py: 0.25 }}
          >
            {probing ? '测速中' : '重新测速'}
          </Button>
        </Box>
        <Divider />
        {endpoints.length === 0 ? (
          <Box sx={{ px: 2, py: 2 }}>
            <Typography variant="caption" color="text.secondary">
              暂无可用下载节点
            </Typography>
          </Box>
        ) : (
          endpoints.map((ep) => {
            const isSelected = ep.id === (selected?.id ?? '');
            return (
              <MenuItem
                key={ep.id}
                selected={isSelected}
                onClick={() => {
                  onSelect(ep.id);
                  setAnchorEl(null);
                }}
                sx={{ py: 1, mx: 0.75, my: 0.25, borderRadius: 1.5 }}
              >
                <ListItemIcon sx={{ minWidth: 28 }}>
                  {isSelected ? <CheckIcon fontSize="small" color="primary" /> : null}
                </ListItemIcon>
                <ListItemText
                  primary={
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                      <span>{ep.name}</span>
                      {ep.type && ep.type !== 'direct' && (
                        <Chip
                          size="small"
                          label={ep.type === 'esa' ? 'ESA' : ep.type === 'edgeone' ? 'EdgeOne' : 'CDN'}
                          color="info"
                          variant="outlined"
                          sx={{ height: 18, fontSize: '0.65rem' }}
                        />
                      )}
                    </Box>
                  }
                  secondary={ep.baseUrl}
                  slotProps={{ primary: { variant: 'body2', noWrap: true, sx: { fontWeight: 500 } }, secondary: { variant: 'caption', noWrap: true } }}
                />
                <Chip
                  size="small"
                  label={ep.healthy && ep.latencyMs !== null ? `${ep.latencyMs}ms` : '离线'}
                  color={latencyColor(ep)}
                  variant="outlined"
                  sx={{ ml: 1, height: 22, fontSize: '0.7rem' }}
                />
              </MenuItem>
            );
          })
        )}
      </Menu>
    </>
  );
}
