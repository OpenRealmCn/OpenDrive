import type { DownloadUrlResponse } from '@shared/types';
import AudiotrackOutlinedIcon from '@mui/icons-material/AudiotrackOutlined';
import CheckIcon from '@mui/icons-material/Check';
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import CloseIcon from '@mui/icons-material/Close';
import CodeIcon from '@mui/icons-material/Code';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import DownloadOutlinedIcon from '@mui/icons-material/DownloadOutlined';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import RestartAltIcon from '@mui/icons-material/RestartAlt';
import VisibilityOutlinedIcon from '@mui/icons-material/VisibilityOutlined';
import ZoomInIcon from '@mui/icons-material/ZoomIn';
import ZoomOutIcon from '@mui/icons-material/ZoomOut';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Dialog from '@mui/material/Dialog';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import IconButton from '@mui/material/IconButton';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import { useTheme } from '@mui/material/styles';
import useMediaQuery from '@mui/material/useMediaQuery';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { formatBytes } from '../download/downloader';
import {
  detectCodeLanguage,
  detectPreviewKind,
  highlightCodeToHtml,
  blockRemoteMarkdownImages,
  renderSafeMarkdown,
  TEXT_PREVIEW_MAX_BYTES,
} from '../utils/preview';
import { FileIcon } from './FileIcon';

export interface PreviewFileTarget {
  id: string;
  name: string;
  size: number;
  mime: string;
  driver?: string;
  sha256?: string | null;
}

interface Props {
  open: boolean;
  file: PreviewFileTarget | null;
  siblings?: PreviewFileTarget[];
  onSelectFile?: (file: PreviewFileTarget) => void;
  resolvePreviewUrl: (file: PreviewFileTarget) => Promise<DownloadUrlResponse>;
  onDownload: (file: PreviewFileTarget) => void;
  onClose: () => void;
}

export function FilePreviewModal({
  open,
  file,
  siblings = [],
  onSelectFile,
  resolvePreviewUrl,
  onDownload,
  onClose,
}: Props) {
  const theme = useTheme();
  const isMobile = useMediaQuery(theme.breakpoints.down('sm'));
  const isDark = theme.palette.mode === 'dark';

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [textContent, setTextContent] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [mdMode, setMdMode] = useState<'rendered' | 'source'>('rendered');
  const [copied, setCopied] = useState(false);
  const [allowRemoteImages, setAllowRemoteImages] = useState(false);
  const resolvePreviewUrlRef = useRef(resolvePreviewUrl);
  resolvePreviewUrlRef.current = resolvePreviewUrl;

  const kind = useMemo(
    () => (file ? detectPreviewKind(file.name, file.mime) : 'unsupported'),
    [file]
  );
  const codeLang = useMemo(() => (file ? detectCodeLanguage(file.name) : undefined), [file]);

  const currentIdx = useMemo(() => {
    if (!file || siblings.length === 0) return -1;
    return siblings.findIndex((s) => s.id === file.id);
  }, [file, siblings]);

  const canPrev = Boolean(onSelectFile && currentIdx > 0);
  const canNext = Boolean(onSelectFile && currentIdx >= 0 && currentIdx < siblings.length - 1);

  const goPrev = useCallback(() => {
    if (canPrev && onSelectFile) {
      onSelectFile(siblings[currentIdx - 1]!);
    }
  }, [canPrev, onSelectFile, siblings, currentIdx]);

  const goNext = useCallback(() => {
    if (canNext && onSelectFile) {
      onSelectFile(siblings[currentIdx + 1]!);
    }
  }, [canNext, onSelectFile, siblings, currentIdx]);

  useEffect(() => {
    if (!open || !file) {
      setPreviewUrl(null);
      setTextContent(null);
      setError('');
      setTruncated(false);
      return;
    }

    setZoom(1);
    setMdMode('rendered');
    setCopied(false);
    setError('');
    setPreviewUrl(null);
    setTextContent(null);
    setTruncated(false);

    if (kind === 'unsupported') {
      setLoading(false);
      return;
    }

    const ac = new AbortController();
    setLoading(true);

    (async () => {
      try {
        const res = await resolvePreviewUrlRef.current(file);
        if (ac.signal.aborted) return;
        setPreviewUrl(res.url);

        if (kind === 'markdown' || kind === 'code') {
          const isOverLimit = file.size > TEXT_PREVIEW_MAX_BYTES;
          const headers: Record<string, string> = {};
          if (isOverLimit) {
            headers.Range = `bytes=0-${TEXT_PREVIEW_MAX_BYTES - 1}`;
          }
          const resp = await fetch(res.url, { headers, signal: ac.signal });
          if (!resp.ok && resp.status !== 206) {
            throw new Error(`读取文件内容失败 (HTTP ${resp.status})`);
          }
          const buf = await resp.arrayBuffer();
          if (ac.signal.aborted) return;
          const slice =
            buf.byteLength > TEXT_PREVIEW_MAX_BYTES
              ? buf.slice(0, TEXT_PREVIEW_MAX_BYTES)
              : buf;
          const decoded = new TextDecoder('utf-8', { fatal: false }).decode(slice);
          setTextContent(decoded);
          setTruncated(isOverLimit || buf.byteLength > TEXT_PREVIEW_MAX_BYTES);
        }
      } catch (err) {
        if (ac.signal.aborted) return;
        setError(err instanceof Error ? err.message : '加载预览失败');
      } finally {
        if (!ac.signal.aborted) {
          setLoading(false);
        }
      }
    })();

    return () => ac.abort();
  }, [open, file, kind]);

  // Keyboard shortcuts for gallery navigation & image zoom
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') {
        goPrev();
      } else if (e.key === 'ArrowRight') {
        goNext();
      } else if (kind === 'image' && (e.key === '+' || e.key === '=')) {
        setZoom((z) => Math.min(4, Math.round((z + 0.25) * 100) / 100));
      } else if (kind === 'image' && e.key === '-') {
        setZoom((z) => Math.max(0.25, Math.round((z - 0.25) * 100) / 100));
      } else if (kind === 'image' && e.key === '0') {
        setZoom(1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, goPrev, goNext, kind]);

  const markdownRender = useMemo(() => {
    if (kind !== 'markdown' || textContent === null) return { html: '', blockedCount: 0 };
    const safe = renderSafeMarkdown(textContent);
    if (allowRemoteImages) return { html: safe, blockedCount: 0 };
    const origin = typeof window !== 'undefined' ? window.location.origin : undefined;
    return blockRemoteMarkdownImages(safe, origin);
  }, [kind, textContent, allowRemoteImages]);
  const renderedMarkdownHtml = markdownRender.html;

  useEffect(() => {
    setAllowRemoteImages(false);
  }, [file?.id, open]);

  const highlightedCodeHtml = useMemo(() => {
    if ((kind !== 'code' && kind !== 'markdown') || textContent === null) return '';
    return highlightCodeToHtml(textContent, kind === 'markdown' ? 'markdown' : codeLang);
  }, [kind, textContent, codeLang]);

  const handleCopyText = async () => {
    if (!textContent) return;
    try {
      await navigator.clipboard.writeText(textContent);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  if (!file) return null;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      fullScreen={isMobile}
      maxWidth="lg"
      fullWidth
      slotProps={{
        paper: {
          sx: {
            height: isMobile ? '100%' : '86vh',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
          },
        },
      }}
    >
      <DialogTitle sx={{ py: 1.25, px: 2, borderBottom: 1, borderColor: 'divider' }}>
        <Stack
          direction={{ xs: 'column', sm: 'row' }}
          spacing={1}
          sx={{
            alignItems: { xs: 'stretch', sm: 'center' },
            justifyContent: 'space-between',
          }}
        >
          <Stack direction="row" spacing={1.25} sx={{ alignItems: 'center', minWidth: 0, flex: 1 }}>
            <FileIcon name={file.name} mime={file.mime} size="sm" />
            <Box sx={{ minWidth: 0 }}>
              <Typography variant="subtitle1" noWrap sx={{ fontWeight: 600 }} title={file.name}>
                {file.name}
              </Typography>
              <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                <Typography variant="caption" color="text.secondary">
                  {formatBytes(file.size)}
                </Typography>
                {file.driver && (
                  <Chip
                    size="small"
                    label={file.driver.toUpperCase()}
                    variant="outlined"
                    sx={{ height: 18, fontSize: '0.66rem' }}
                  />
                )}
                {siblings.length > 1 && currentIdx >= 0 && (
                  <Typography variant="caption" color="text.secondary">
                    {currentIdx + 1} / {siblings.length}
                  </Typography>
                )}
              </Stack>
            </Box>
          </Stack>

          <Stack
            direction="row"
            spacing={0.5}
            useFlexGap
            sx={{
              alignItems: 'center',
              flexShrink: 0,
              flexWrap: 'wrap',
              justifyContent: { xs: 'flex-end', sm: 'flex-start' },
              maxWidth: '100%',
            }}
          >
            {kind === 'image' && (
              <>
                <Tooltip title="缩小 (-)">
                  <IconButton
                    size="small"
                    onClick={() => setZoom((z) => Math.max(0.25, Math.round((z - 0.25) * 100) / 100))}
                  >
                    <ZoomOutIcon fontSize="small" />
                  </IconButton>
                </Tooltip>
                <Typography variant="caption" sx={{ minWidth: 40, textAlign: 'center' }}>
                  {Math.round(zoom * 100)}%
                </Typography>
                <Tooltip title="放大 (+)">
                  <IconButton
                    size="small"
                    onClick={() => setZoom((z) => Math.min(4, Math.round((z + 0.25) * 100) / 100))}
                  >
                    <ZoomInIcon fontSize="small" />
                  </IconButton>
                </Tooltip>
                <Tooltip title="重置缩放 (0)">
                  <IconButton size="small" onClick={() => setZoom(1)}>
                    <RestartAltIcon fontSize="small" />
                  </IconButton>
                </Tooltip>
              </>
            )}

            {kind === 'markdown' && (
              <ToggleButtonGroup
                size="small"
                exclusive
                value={mdMode}
                onChange={(_, v) => v && setMdMode(v)}
                sx={{ mr: 0.5 }}
              >
                <ToggleButton value="rendered" sx={{ py: 0.35, px: 1, fontSize: '0.75rem', whiteSpace: 'nowrap' }}>
                  <VisibilityOutlinedIcon sx={{ fontSize: 16, mr: 0.5, display: { xs: 'none', sm: 'inline-block' } }} />
                  预览
                </ToggleButton>
                <ToggleButton value="source" sx={{ py: 0.35, px: 1, fontSize: '0.75rem', whiteSpace: 'nowrap' }}>
                  <CodeIcon sx={{ fontSize: 16, mr: 0.5, display: { xs: 'none', sm: 'inline-block' } }} />
                  源码
                </ToggleButton>
              </ToggleButtonGroup>
            )}

            {(kind === 'code' || (kind === 'markdown' && mdMode === 'source')) && textContent !== null && (
              <Tooltip title={copied ? '已复制' : '复制内容'}>
                <IconButton size="small" onClick={() => void handleCopyText()}>
                  {copied ? <CheckIcon fontSize="small" color="success" /> : <ContentCopyIcon fontSize="small" />}
                </IconButton>
              </Tooltip>
            )}

            {kind === 'pdf' && previewUrl && (
              <Tooltip title="新标签页打开 PDF">
                <IconButton size="small" component="a" href={previewUrl} target="_blank" rel="noopener noreferrer">
                  <OpenInNewIcon fontSize="small" />
                </IconButton>
              </Tooltip>
            )}

            {siblings.length > 1 && onSelectFile && (
              <>
                <Tooltip title="上一个 (←)">
                  <span>
                    <IconButton size="small" disabled={!canPrev} onClick={goPrev}>
                      <ChevronLeftIcon fontSize="small" />
                    </IconButton>
                  </span>
                </Tooltip>
                <Tooltip title="下一个 (→)">
                  <span>
                    <IconButton size="small" disabled={!canNext} onClick={goNext}>
                      <ChevronRightIcon fontSize="small" />
                    </IconButton>
                  </span>
                </Tooltip>
              </>
            )}

            <Tooltip title="下载文件">
              <IconButton size="small" color="primary" onClick={() => onDownload(file)}>
                <DownloadOutlinedIcon fontSize="small" />
              </IconButton>
            </Tooltip>

            <Tooltip title="关闭">
              <IconButton size="small" onClick={onClose}>
                <CloseIcon fontSize="small" />
              </IconButton>
            </Tooltip>
          </Stack>
        </Stack>
      </DialogTitle>

      <DialogContent
        sx={{
          p: 0,
          flex: 1,
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          position: 'relative',
          bgcolor:
            kind === 'image' || kind === 'video'
              ? isDark
                ? '#0b0d10'
                : '#111827'
              : 'background.default',
        }}
      >
        {loading && (
          <Stack
            spacing={1.5}
            sx={{ flex: 1, alignItems: 'center', justifyContent: 'center', p: 4 }}
          >
            <CircularProgress />
            <Typography variant="body2" color={kind === 'image' || kind === 'video' ? 'grey.300' : 'text.secondary'}>
              正在加载预览...
            </Typography>
          </Stack>
        )}

        {!loading && error && (
          <Stack spacing={2} sx={{ flex: 1, alignItems: 'center', justifyContent: 'center', p: 4 }}>
            <Alert severity="error" sx={{ maxWidth: 480 }}>
              {error}
            </Alert>
            <Button
              variant="contained"
              startIcon={<DownloadOutlinedIcon />}
              onClick={() => onDownload(file)}
            >
              直接下载文件
            </Button>
          </Stack>
        )}

        {!loading && !error && kind === 'image' && previewUrl && (
          <Box
            sx={{
              flex: 1,
              overflow: 'auto',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              p: 2,
            }}
          >
            <Box
              component="img"
              src={previewUrl}
              alt={file.name}
              onClick={() => setZoom((z) => (z === 1 ? 2 : 1))}
              sx={{
                maxWidth: zoom === 1 ? '100%' : 'none',
                maxHeight: zoom === 1 ? '100%' : 'none',
                transform: `scale(${zoom})`,
                transformOrigin: 'center center',
                transition: 'transform 0.15s ease',
                cursor: zoom === 1 ? 'zoom-in' : 'zoom-out',
                userSelect: 'none',
                borderRadius: 1,
              }}
            />
          </Box>
        )}

        {!loading && !error && kind === 'video' && previewUrl && (
          <Box
            sx={{
              flex: 1,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              p: { xs: 1, sm: 2 },
            }}
          >
            <Box
              component="video"
              controls
              playsInline
              preload="metadata"
              src={previewUrl}
              sx={{
                width: '100%',
                height: '100%',
                maxHeight: '100%',
                outline: 'none',
                borderRadius: 1,
                bgcolor: '#000',
              }}
            />
          </Box>
        )}

        {!loading && !error && kind === 'audio' && previewUrl && (
          <Stack
            spacing={3}
            sx={{ flex: 1, alignItems: 'center', justifyContent: 'center', p: 4 }}
          >
            <Paper
              variant="outlined"
              sx={{
                p: 4,
                width: '100%',
                maxWidth: 520,
                textAlign: 'center',
                borderRadius: 3,
              }}
            >
              <Stack spacing={2} sx={{ alignItems: 'center' }}>
                <AudiotrackOutlinedIcon color="primary" sx={{ fontSize: 56 }} />
                <Typography variant="h6" sx={{ wordBreak: 'break-word' }}>
                  {file.name}
                </Typography>
                <Typography variant="caption" color="text.secondary">
                  {formatBytes(file.size)} · {file.mime}
                </Typography>
                <Box
                  component="audio"
                  controls
                  preload="metadata"
                  src={previewUrl}
                  sx={{ width: '100%', mt: 1 }}
                />
              </Stack>
            </Paper>
          </Stack>
        )}

        {!loading && !error && kind === 'pdf' && previewUrl && (
          <Box sx={{ flex: 1, display: 'flex', flexDirection: 'column', height: '100%' }}>
            <Box
              component="iframe"
              src={previewUrl}
              title={file.name}
              sx={{
                flex: 1,
                width: '100%',
                height: '100%',
                border: 0,
                bgcolor: '#fff',
              }}
            />
          </Box>
        )}

        {!loading && !error && (kind === 'markdown' || kind === 'code') && textContent !== null && (
          <Box sx={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            {truncated && (
              <Alert
                severity="info"
                action={
                  <Button size="small" color="inherit" onClick={() => onDownload(file)}>
                    下载查看完整内容
                  </Button>
                }
                sx={{ borderRadius: 0 }}
              >
                文件超过 2 MB，当前仅预览前 2 MB 内容
              </Alert>
            )}

            {kind === 'markdown' && mdMode === 'rendered' ? (
              <>
              {markdownRender.blockedCount > 0 && (
                <Alert
                  severity="info"
                  icon={false}
                  data-testid="md-remote-images-banner"
                  sx={{ borderRadius: 0, py: 0.25, alignItems: 'center', flexWrap: 'wrap' }}
                  action={
                    <Button size="small" color="inherit" onClick={() => setAllowRemoteImages(true)}>
                      加载外部图片
                    </Button>
                  }
                >
                  已阻止 {markdownRender.blockedCount} 张外部图片（防止第三方追踪）
                </Alert>
              )}
              <Box
                sx={{
                  flex: 1,
                  overflow: 'auto',
                  p: { xs: 2, sm: 4 },
                  maxWidth: 920,
                  width: '100%',
                  mx: 'auto',
                  lineHeight: 1.75,
                  '& h1, & h2, & h3, & h4': { mt: 2.5, mb: 1, fontWeight: 700 },
                  '& h1': { fontSize: '1.75rem', borderBottom: 1, borderColor: 'divider', pb: 0.75 },
                  '& h2': { fontSize: '1.4rem', borderBottom: 1, borderColor: 'divider', pb: 0.5 },
                  '& p': { my: 1.25 },
                  '& pre': {
                    p: 2,
                    borderRadius: 2,
                    overflow: 'auto',
                    bgcolor: isDark ? '#161b22' : '#f6f8fa',
                    fontSize: '0.86rem',
                  },
                  '& code': {
                    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                    px: 0.6,
                    py: 0.2,
                    borderRadius: 1,
                    bgcolor: isDark ? 'rgba(255,255,255,0.08)' : 'rgba(15,23,42,0.06)',
                    fontSize: '0.88em',
                  },
                  '& pre code': { p: 0, bgcolor: 'transparent' },
                  '& blockquote': {
                    borderLeft: '4px solid',
                    borderColor: 'primary.main',
                    pl: 2,
                    ml: 0,
                    color: 'text.secondary',
                  },
                  '& table': {
                    borderCollapse: 'collapse',
                    width: '100%',
                    my: 2,
                  },
                  '& th, & td': {
                    border: 1,
                    borderColor: 'divider',
                    px: 1.5,
                    py: 0.75,
                    textAlign: 'left',
                  },
                  '& img': { maxWidth: '100%', borderRadius: 1 },
                  '& a': { color: 'primary.main' },
                }}
                dangerouslySetInnerHTML={{ __html: renderedMarkdownHtml }}
              />
              </>
            ) : (
              <Box
                sx={{
                  flex: 1,
                  overflow: 'auto',
                  p: { xs: 1.5, sm: 2.5 },
                  bgcolor: isDark ? '#0d1117' : '#f8fafc',
                  color: isDark ? '#e6edf3' : '#1e293b',
                  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                  fontSize: '0.86rem',
                  lineHeight: 1.6,
                  '& .hljs-keyword, & .hljs-selector-tag, & .hljs-literal': {
                    color: isDark ? '#ff7b72' : '#cf222e',
                  },
                  '& .hljs-string, & .hljs-doctag, & .hljs-regexp': {
                    color: isDark ? '#a5d6ff' : '#0a3069',
                  },
                  '& .hljs-title, & .hljs-section, & .hljs-function': {
                    color: isDark ? '#d2a8ff' : '#8250df',
                  },
                  '& .hljs-number, & .hljs-attr, & .hljs-variable, & .hljs-constant': {
                    color: isDark ? '#79c0ff' : '#0550ae',
                  },
                  '& .hljs-comment, & .hljs-quote': {
                    color: isDark ? '#8b949e' : '#6e7781',
                    fontStyle: 'italic',
                  },
                  '& .hljs-type, & .hljs-built_in': {
                    color: isDark ? '#ffa657' : '#953800',
                  },
                }}
              >
                <Box
                  component="pre"
                  sx={{ m: 0, whiteSpace: 'pre', overflowX: 'auto' }}
                >
                  <Box
                    component="code"
                    dangerouslySetInnerHTML={{ __html: highlightedCodeHtml }}
                  />
                </Box>
              </Box>
            )}
          </Box>
        )}

        {!loading && !error && kind === 'unsupported' && (
          <Stack
            spacing={2}
            sx={{ flex: 1, alignItems: 'center', justifyContent: 'center', p: 4, textAlign: 'center' }}
          >
            <FileIcon name={file.name} mime={file.mime} size="lg" />
            <Typography variant="h6" sx={{ wordBreak: 'break-word', maxWidth: 480 }}>
              {file.name}
            </Typography>
            <Typography variant="body2" color="text.secondary">
              当前文件类型（{file.mime || 'application/octet-stream'}）暂不支持在线预览，请下载后查看
            </Typography>
            {file.sha256 && (
              <Typography variant="caption" color="text.secondary" sx={{ fontFamily: 'monospace' }}>
                SHA-256: {file.sha256.slice(0, 16)}…
              </Typography>
            )}
            <Button
              variant="contained"
              size="large"
              startIcon={<DownloadOutlinedIcon />}
              onClick={() => onDownload(file)}
            >
              下载文件 ({formatBytes(file.size)})
            </Button>
          </Stack>
        )}
      </DialogContent>
    </Dialog>
  );
}
