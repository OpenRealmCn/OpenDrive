import { isSwDownloadSupported, startSwAcceleratedDownload } from '../download/swDownloader';
import type {
  FileItem,
  FileViewMode,
  FolderItem,
  FolderListResult,
  QuotaStatus,
  UploadDriverChoice,
} from '@shared/types';
import ArrowDownwardIcon from '@mui/icons-material/ArrowDownward';
import ArrowUpwardIcon from '@mui/icons-material/ArrowUpward';
import CampaignOutlinedIcon from '@mui/icons-material/CampaignOutlined';
import CloudDownloadOutlinedIcon from '@mui/icons-material/CloudDownloadOutlined';
import CloudUploadOutlinedIcon from '@mui/icons-material/CloudUploadOutlined';
import CreateNewFolderOutlinedIcon from '@mui/icons-material/CreateNewFolderOutlined';
import FolderOutlinedIcon from '@mui/icons-material/FolderOutlined';
import GridViewOutlinedIcon from '@mui/icons-material/GridViewOutlined';
import HomeOutlinedIcon from '@mui/icons-material/HomeOutlined';
import RefreshIcon from '@mui/icons-material/Refresh';
import ViewListOutlinedIcon from '@mui/icons-material/ViewListOutlined';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Breadcrumbs from '@mui/material/Breadcrumbs';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import IconButton from '@mui/material/IconButton';
import Link from '@mui/material/Link';
import List from '@mui/material/List';
import ListItemButton from '@mui/material/ListItemButton';
import ListItemIcon from '@mui/material/ListItemIcon';
import ListItemText from '@mui/material/ListItemText';
import MenuItem from '@mui/material/MenuItem';
import Paper from '@mui/material/Paper';
import Select from '@mui/material/Select';
import Snackbar from '@mui/material/Snackbar';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import { alpha } from '@mui/material/styles';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, getProbedEndpoints, type ProbedEndpoint } from '../api/client';
import { AppShell, type NavSection } from '../components/AppShell';
import { FileList, type SortField, type SortOrder } from '../components/FileList';
import { FilePreviewModal } from '../components/FilePreviewModal';
import { OfflineDownloadDialog } from '../components/OfflineDownloadDialog';
import { ShareModal, type ShareModalTarget } from '../components/ShareModal';
import { UploadQueue } from '../components/UploadQueue';
import { downloadSegmentedWithFailover } from '../download/downloader';
import { useAppTheme } from '../theme/ThemeContext';
import { clearUploadResumeKey, getPersistedSessionId, runFileUpload, type UploadTaskState } from '../upload/uploader';

interface Props {
  onNavigate: (section: NavSection) => void;
  onLoggedOut: () => void;
}

interface PendingUploadMeta {
  file: File;
  folderId: string | null;
  driver: UploadDriverChoice;
}

export function Drive({ onNavigate, onLoggedOut }: Props) {
  const { siteConfig, uploadConfig } = useAppTheme();

  const [folderId, setFolderId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [listing, setListing] = useState<FolderListResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [quota, setQuota] = useState<QuotaStatus | null>(null);

  const [viewMode, setViewMode] = useState<FileViewMode>(siteConfig.defaultViewMode);
  const [viewModeTouched, setViewModeTouched] = useState(false);
  const [sortField, setSortField] = useState<SortField>('name');
  const [sortOrder, setSortOrder] = useState<SortOrder>('asc');

  const [driverChoice, setDriverChoice] = useState<UploadDriverChoice>(
    siteConfig.defaultUploadDriver
  );
  const [driverTouched, setDriverTouched] = useState(false);

  const [endpoints, setEndpoints] = useState<ProbedEndpoint[]>([]);
  const [selectedEndpointId, setSelectedEndpointId] = useState('');
  const [probing, setProbing] = useState(false);

  const [uploadTasks, setUploadTasks] = useState<UploadTaskState[]>([]);
  const abortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const abortReasonRef = useRef<Map<string, 'pause' | 'cancel'>>(new Map());
  const uploadSessionRef = useRef<Map<string, string>>(new Map());
  const uploadMetaRef = useRef<Map<string, PendingUploadMeta>>(new Map());
  // File-level upload queue: at most fileConcurrency files run at once; the rest wait as 'pending'.
  const fileQueueRef = useRef<string[]>([]);
  const activeFilesRef = useRef<Set<string>>(new Set());
  const pumpQueueRef = useRef<() => void>(() => {});
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [isDragging, setIsDragging] = useState(false);
  const dragCounterRef = useRef(0);

  const [shareTarget, setShareTarget] = useState<ShareModalTarget | null>(null);
  const [previewFile, setPreviewFile] = useState<FileItem | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [downloadNote, setDownloadNote] = useState('');
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const [snack, setSnack] = useState<string>('');

  // Dialog states
  const [createFolderOpen, setCreateFolderOpen] = useState(false);
  const [offlineOpen, setOfflineOpen] = useState(false);
  const [offlineActiveCount, setOfflineActiveCount] = useState(0);
  const [newFolderName, setNewFolderName] = useState('');

  const [renameTarget, setRenameTarget] = useState<
    { kind: 'folder'; item: FolderItem } | { kind: 'file'; item: FileItem } | null
  >(null);
  const [renameValue, setRenameValue] = useState('');

  const [deleteTarget, setDeleteTarget] = useState<
    { kind: 'folder'; item: FolderItem } | { kind: 'file'; item: FileItem } | null
  >(null);

  const [moveTarget, setMoveTarget] = useState<FileItem | null>(null);
  const [moveFolders, setMoveFolders] = useState<FolderItem[]>([]);
  const [moveParentId, setMoveParentId] = useState<string | null>(null);

  // Sync defaults from siteConfig when loaded (if user hasn't manually changed them)
  useEffect(() => {
    if (!viewModeTouched) setViewMode(siteConfig.defaultViewMode);
  }, [siteConfig.defaultViewMode, viewModeTouched]);

  useEffect(() => {
    if (!driverTouched) setDriverChoice(siteConfig.defaultUploadDriver);
  }, [siteConfig.defaultUploadDriver, driverTouched]);

  const loadFolder = useCallback(async (targetId: string | null, q = '') => {
    setLoading(true);
    setError('');
    try {
      const data = await api.folders.list({ parentId: targetId, q: q.trim() || undefined });
      setListing(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载目录失败');
    } finally {
      setLoading(false);
    }
  }, []);

  const loadQuota = useCallback(async () => {
    try {
      const q = await api.admin.quota();
      setQuota(q);
    } catch {
      // Non-fatal
    }
  }, []);

  const probe = useCallback(async (force = false) => {
    setProbing(true);
    try {
      const list = await getProbedEndpoints(force);
      setEndpoints(list);
      if (list.length > 0) {
        setSelectedEndpointId((prev) =>
          prev && list.some((e) => e.id === prev) ? prev : list[0]!.id
        );
      }
    } catch {
      // Non-fatal
    } finally {
      setProbing(false);
    }
  }, []);

  useEffect(() => {
    void loadFolder(folderId, searchQuery);
  }, [folderId, searchQuery, loadFolder]);

  useEffect(() => {
    void probe(false);
    void loadQuota();
  }, [probe, loadQuota]);

  // Warn before closing/reloading page while uploads are active
  const hasActiveUploads = uploadTasks.some(
    (t) => t.status === 'uploading' || t.status === 'hashing' || t.status === 'pending'
  );
  useEffect(() => {
    if (!hasActiveUploads) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [hasActiveUploads]);

  const enqueueQueued = (localId: string) => {
    if (!fileQueueRef.current.includes(localId) && !activeFilesRef.current.has(localId)) {
      fileQueueRef.current.push(localId);
    }
    setUploadTasks((prev) =>
      prev.map((t) =>
        t.localId === localId && t.status !== 'uploading' && t.status !== 'hashing'
          ? { ...t, status: 'pending', message: '排队中，等待空闲上传通道...' }
          : t
      )
    );
    pumpQueueRef.current();
  };

  const startSingleUpload = useCallback(
    (localId: string, file: File, targetFolderId: string | null, driver: UploadDriverChoice) => {
      const controller = new AbortController();
      abortReasonRef.current.delete(localId);
      abortControllersRef.current.set(localId, controller);
      uploadMetaRef.current.set(localId, { file, folderId: targetFolderId, driver });

      setUploadTasks((prev) => {
        const existing = prev.find((t) => t.localId === localId);
        const initial: UploadTaskState = {
          localId,
          fileName: file.name,
          totalSize: file.size,
          uploadedBytes: existing?.status === 'paused' ? existing.uploadedBytes : 0,
          driver,
          sessionId: existing?.sessionId,
          status: 'uploading',
          message: existing?.status === 'paused' ? '正在恢复断点续传...' : '等待上传...',
        };
        return existing
          ? prev.map((t) => (t.localId === localId ? initial : t))
          : [...prev, initial];
      });

      runFileUpload({
        file,
        folderId: targetFolderId,
        driverChoice: driver,
        signal: controller.signal,
        uploadConfig,
        onUpdate: (patch) => {
          if (patch.sessionId) {
            uploadSessionRef.current.set(localId, patch.sessionId);
          }
          setUploadTasks((prev) =>
            prev.map((t) => (t.localId === localId ? { ...t, ...patch } : t))
          );
        },
      })
        .then((doneFile) => {
          uploadMetaRef.current.delete(localId);
          uploadSessionRef.current.delete(localId);
          setUploadTasks((prev) =>
            prev.map((t) =>
              t.localId === localId
                ? {
                    ...t,
                    uploadedBytes: file.size,
                    status: 'done',
                    message: t.instant ? '秒传成功' : '上传完成',
                    result: doneFile,
                  }
                : t
            )
          );
          void loadFolder(folderId, searchQuery);
          void loadQuota();
        })
        .catch((err: unknown) => {
          const reason = abortReasonRef.current.get(localId);
          abortReasonRef.current.delete(localId);
          const isAbort = err instanceof DOMException && err.name === 'AbortError';
          if (isAbort && reason === 'pause') {
            setUploadTasks((prev) =>
              prev.map((t) =>
                t.localId === localId
                  ? { ...t, status: 'paused', message: '已暂停，点击继续可断点续传' }
                  : t
              )
            );
            return;
          }
          if (isAbort || reason === 'cancel') {
            setUploadTasks((prev) =>
              prev.map((t) =>
                t.localId === localId
                  ? { ...t, status: 'canceled', message: '已取消上传' }
                  : t
              )
            );
            return;
          }
          const msg = err instanceof Error ? err.message : '上传失败';
          setUploadTasks((prev) =>
            prev.map((t) =>
              t.localId === localId ? { ...t, status: 'error', message: msg } : t
            )
          );
        })
        .finally(() => {
          abortControllersRef.current.delete(localId);
          activeFilesRef.current.delete(localId);
          pumpQueueRef.current();
        });
    },
    [folderId, searchQuery, uploadConfig, loadFolder, loadQuota]
  );

  const startSingleUploadRef = useRef(startSingleUpload);
  startSingleUploadRef.current = startSingleUpload;

  const pumpFileQueue = () => {
    const raw = uploadConfig?.fileConcurrency;
    const limit =
      typeof raw === 'number' && Number.isFinite(raw) ? Math.max(1, Math.min(6, Math.floor(raw))) : 2;
    while (activeFilesRef.current.size < limit && fileQueueRef.current.length > 0) {
      const localId = fileQueueRef.current.shift()!;
      const meta = uploadMetaRef.current.get(localId);
      if (!meta || activeFilesRef.current.has(localId)) continue;
      activeFilesRef.current.add(localId);
      startSingleUploadRef.current(localId, meta.file, meta.folderId, meta.driver);
    }
  };
  pumpQueueRef.current = pumpFileQueue;

  useEffect(() => {
    pumpQueueRef.current();
  }, [uploadConfig?.fileConcurrency]);

  const enqueueFiles = useCallback(
    (fileList: FileList | File[]) => {
      const files = Array.from(fileList);
      if (files.length === 0) return;
      const queued: UploadTaskState[] = [];
      for (const file of files) {
        const localId = `up_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        uploadMetaRef.current.set(localId, { file, folderId, driver: driverChoice });
        queued.push({
          localId,
          fileName: file.name,
          totalSize: file.size,
          uploadedBytes: 0,
          driver: driverChoice,
          status: 'pending',
          message: '排队中，等待空闲上传通道...',
        });
        fileQueueRef.current.push(localId);
      }
      setUploadTasks((prev) => [...prev, ...queued]);
      pumpQueueRef.current();
    },
    [folderId, driverChoice, startSingleUpload]
  );

  const handlePauseUpload = (localId: string) => {
    abortReasonRef.current.set(localId, 'pause');
    const ctrl = abortControllersRef.current.get(localId);
    if (ctrl) {
      ctrl.abort();
    } else {
      fileQueueRef.current = fileQueueRef.current.filter((id) => id !== localId);
      setUploadTasks((prev) =>
        prev.map((t) =>
          t.localId === localId
            ? { ...t, status: 'paused', message: '已暂停，点击继续可断点续传' }
            : t
        )
      );
    }
  };

  const handleResumeUpload = (localId: string) => {
    if (uploadMetaRef.current.has(localId)) {
      enqueueQueued(localId);
    }
  };

  const handleCancelUpload = (localId: string) => {
    fileQueueRef.current = fileQueueRef.current.filter((id) => id !== localId);
    abortReasonRef.current.set(localId, 'cancel');
    const ctrl = abortControllersRef.current.get(localId);
    if (ctrl) ctrl.abort();

    const meta = uploadMetaRef.current.get(localId);
    const sessionId =
      uploadSessionRef.current.get(localId) ||
      (meta ? getPersistedSessionId(meta.file, meta.folderId) : null);

    if (meta) {
      clearUploadResumeKey(meta.file, meta.folderId);
    }
    uploadSessionRef.current.delete(localId);

    setUploadTasks((prev) =>
      prev.map((t) =>
        t.localId === localId ? { ...t, status: 'canceled', message: '已取消上传' } : t
      )
    );

    if (sessionId) {
      void api.uploads.abort(sessionId).catch(() => {
        // Best-effort remote cleanup
      });
    }
  };

  const handleRetryUpload = (localId: string) => {
    if (uploadMetaRef.current.has(localId)) {
      enqueueQueued(localId);
    }
  };

  const handleRetryAllFailed = () => {
    for (const task of uploadTasks) {
      if (task.status === 'error') {
        handleRetryUpload(task.localId);
      }
    }
  };

  const handleClearDoneUploads = () => {
    setUploadTasks((prev) =>
      prev.filter((t) => t.status === 'uploading' || t.status === 'pending' || t.status === 'paused')
    );
  };

  // Drag & drop handlers
  const handleDragEnter = (e: React.DragEvent) => {
    e.preventDefault();
    dragCounterRef.current += 1;
    if (e.dataTransfer.types.includes('Files')) {
      setIsDragging(true);
    }
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
    if (dragCounterRef.current === 0) {
      setIsDragging(false);
    }
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    dragCounterRef.current = 0;
    setIsDragging(false);
    if (e.dataTransfer.files?.length) {
      enqueueFiles(e.dataTransfer.files);
    }
  };

  // Folder & file actions
  const submitCreateFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newFolderName.trim();
    if (!name) return;
    try {
      await api.folders.create(folderId, name);
      setCreateFolderOpen(false);
      setNewFolderName('');
      setSnack('文件夹已创建');
      await loadFolder(folderId, searchQuery);
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建目录失败');
    }
  };

  const submitRename = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!renameTarget) return;
    const name = renameValue.trim();
    if (!name) return;
    try {
      if (renameTarget.kind === 'folder') {
        await api.folders.update(renameTarget.item.id, { name });
      } else {
        await api.files.update(renameTarget.item.id, { name });
      }
      setRenameTarget(null);
      setSnack('重命名成功');
      await loadFolder(folderId, searchQuery);
    } catch (err) {
      setError(err instanceof Error ? err.message : '重命名失败');
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    try {
      if (deleteTarget.kind === 'folder') {
        await api.folders.delete(deleteTarget.item.id, true);
      } else {
        await api.files.delete(deleteTarget.item.id);
      }
      setDeleteTarget(null);
      setSnack('已删除');
      await Promise.all([loadFolder(folderId, searchQuery), loadQuota()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除失败');
    }
  };

  const openMoveDialog = async (file: FileItem) => {
    setMoveTarget(file);
    setMoveParentId(null);
    try {
      const root = await api.folders.list({ parentId: null });
      setMoveFolders(root.folders);
    } catch {
      setMoveFolders([]);
    }
  };

  const submitMove = async () => {
    if (!moveTarget) return;
    try {
      await api.files.update(moveTarget.id, { folderId: moveParentId });
      setMoveTarget(null);
      setSnack('文件已移动');
      await loadFolder(folderId, searchQuery);
    } catch (err) {
      setError(err instanceof Error ? err.message : '移动文件失败');
    }
  };

  const handleDownloadFile = async (file: FileItem) => {
    setDownloadingId(file.id);
    setDownloadNote(`正在获取 ${file.name} 下载链接...`);
    try {
      const runStandardDownload = () =>
        downloadSegmentedWithFailover({
          getDownloadUrl: (epId) => api.files.downloadUrl(file.id, { endpointId: epId }),
          endpoints,
          preferredEndpointId: selectedEndpointId || undefined,
          onProgress: (_l, _t, txt) => setDownloadNote(`${file.name}: ${txt}`),
        });

      if (isSwDownloadSupported() && file.size >= 8 * 1024 * 1024) {
        try {
          const plan = await api.files.downloadPlan(file.id);
          const started = await startSwAcceleratedDownload(
            plan,
            (p) => {
              if (p.done) {
                setDownloadNote('');
              } else {
                const pct = p.totalBytes > 0 ? Math.round((p.bytesSent / p.totalBytes) * 100) : 0;
                setDownloadNote(`${file.name}: 并发下载中 ${pct}%`);
              }
            },
            () => {
              setDownloadNote(`${file.name}: 并发下载中断，已自动切换为普通下载...`);
              void runStandardDownload()
                .catch((e) => setError(e instanceof Error ? e.message : '下载失败'))
                .finally(() => setDownloadNote(''));
            }
          );
          if (started) return;
          setDownloadNote(`${file.name}: 加速通道不可用，已自动切换为普通下载...`);
        } catch {
          setDownloadNote(`${file.name}: 加速通道初始化失败，已自动切换为普通下载...`);
        }
      }
      await runStandardDownload();
    } catch (err) {
      setError(err instanceof Error ? err.message : '下载失败');
    } finally {
      setDownloadingId(null);
      setDownloadNote('');
    }
  };

  return (
    <AppShell
      activeNav="files"
      onNavigate={onNavigate}
      onLoggedOut={onLoggedOut}
      quota={quota}
      searchQuery={searchQuery}
      onSearchChange={setSearchQuery}
      endpoints={endpoints}
      selectedEndpointId={selectedEndpointId}
      probing={probing}
      onSelectEndpoint={setSelectedEndpointId}
      onReprobeEndpoints={() => void probe(true)}
    >
      <Box
        onDragEnter={handleDragEnter}
        onDragLeave={handleDragLeave}
        onDragOver={handleDragOver}
        onDrop={handleDrop}
        sx={{ position: 'relative', minHeight: 'calc(100vh - 120px)' }}
      >
        {/* Drag & Drop Overlay */}
        {isDragging && (
          <Box
            sx={{
              position: 'fixed',
              inset: 0,
              zIndex: 1300,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              bgcolor: (t) => alpha(t.palette.primary.main, 0.14),
              backdropFilter: 'blur(4px)',
              pointerEvents: 'none',
            }}
          >
            <Paper
              variant="outlined"
              sx={{
                p: 5,
                borderRadius: 4,
                borderWidth: 2,
                borderStyle: 'dashed',
                borderColor: 'primary.main',
                textAlign: 'center',
              }}
            >
              <CloudUploadOutlinedIcon sx={{ fontSize: 56, color: 'primary.main', mb: 1 }} />
              <Typography variant="h6">松开鼠标上传文件到当前目录</Typography>
              <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                当前引擎：{driverChoice === 'auto' ? '自动分流 (R2 优先)' : driverChoice.toUpperCase()}
              </Typography>
            </Paper>
          </Box>
        )}

        <Stack spacing={2}>
          {/* Site Announcement Banner */}
          {siteConfig.siteAnnouncement && !bannerDismissed && (
            <Alert
              severity="info"
              icon={<CampaignOutlinedIcon fontSize="small" />}
              onClose={() => setBannerDismissed(true)}
              sx={{ borderRadius: 2.5 }}
            >
              {siteConfig.siteAnnouncement}
            </Alert>
          )}

          {/* Toolbar */}
          <Paper
            variant="outlined"
            sx={{
              px: 2,
              py: 1.5,
              borderRadius: 3,
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 1.5,
            }}
          >
            {/* Breadcrumbs */}
            <Breadcrumbs aria-label="breadcrumb" sx={{ flex: '1 1 auto', minWidth: 160 }}>
              <Link
                component="button"
                underline="hover"
                color={folderId === null ? 'text.primary' : 'inherit'}
                onClick={() => setFolderId(null)}
                sx={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 0.5,
                  fontWeight: folderId === null ? 700 : 500,
                  fontSize: '0.875rem',
                }}
              >
                <HomeOutlinedIcon sx={{ fontSize: 18 }} />
                全部文件
              </Link>
              {listing?.breadcrumbs.map((crumb, idx) => {
                const isLast = idx === listing.breadcrumbs.length - 1;
                return (
                  <Link
                    key={crumb.id}
                    component="button"
                    underline="hover"
                    color={isLast ? 'text.primary' : 'inherit'}
                    onClick={() => setFolderId(crumb.id)}
                    sx={{ fontWeight: isLast ? 700 : 500, fontSize: '0.875rem' }}
                  >
                    {crumb.name}
                  </Link>
                );
              })}
            </Breadcrumbs>

            {/* Primary Actions & View Controls */}
            <Stack direction="row" spacing={1} sx={{ gap: 1, alignItems: 'center', flexWrap: 'wrap' }}>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                hidden
                onChange={(e) => {
                  if (e.target.files?.length) {
                    enqueueFiles(e.target.files);
                    e.target.value = '';
                  }
                }}
              />

              <Select
                size="small"
                value={driverChoice}
                onChange={(e) => {
                  setDriverTouched(true);
                  setDriverChoice(e.target.value as UploadDriverChoice);
                }}
                sx={{ height: 36, fontSize: '0.82rem', minWidth: 145 }}
              >
                <MenuItem value="auto">自动分流 (R2 优先)</MenuItem>
                <MenuItem value="r2">Cloudflare R2</MenuItem>
                <MenuItem value="telegram">Telegram</MenuItem>
              </Select>

              <Button
                variant="contained"
                size="small"
                startIcon={<CloudUploadOutlinedIcon />}
                onClick={() => fileInputRef.current?.click()}
                sx={{ height: 36 }}
              >
                上传文件
              </Button>

              <Button
                variant="outlined"
                size="small"
                startIcon={<CreateNewFolderOutlinedIcon />}
                onClick={() => {
                  setNewFolderName('');
                  setCreateFolderOpen(true);
                }}
                sx={{ height: 36 }}
              >
                新建文件夹
              </Button>

              <Button
                variant="outlined"
                size="small"
                startIcon={<CloudDownloadOutlinedIcon />}
                onClick={() => setOfflineOpen(true)}
                sx={{ height: 36 }}
              >
                {offlineActiveCount > 0 ? `离线下载 (${offlineActiveCount})` : '离线下载'}
              </Button>

              {/* Sort Controls */}
              <Select
                size="small"
                value={sortField}
                onChange={(e) => setSortField(e.target.value as SortField)}
                sx={{ height: 36, fontSize: '0.82rem', minWidth: 96 }}
              >
                <MenuItem value="name">按名称</MenuItem>
                <MenuItem value="size">按大小</MenuItem>
                <MenuItem value="updatedAt">按时间</MenuItem>
              </Select>

              <Tooltip title={sortOrder === 'asc' ? '升序（点击切换降序）' : '降序（点击切换升序）'}>
                <IconButton
                  size="small"
                  onClick={() => setSortOrder((o) => (o === 'asc' ? 'desc' : 'asc'))}
                  sx={{ border: 1, borderColor: 'divider', borderRadius: 2, width: 36, height: 36 }}
                >
                  {sortOrder === 'asc' ? (
                    <ArrowUpwardIcon fontSize="small" />
                  ) : (
                    <ArrowDownwardIcon fontSize="small" />
                  )}
                </IconButton>
              </Tooltip>

              {/* List / Grid Toggle */}
              <ToggleButtonGroup
                size="small"
                exclusive
                value={viewMode}
                onChange={(_e, next) => {
                  if (next) {
                    setViewModeTouched(true);
                    setViewMode(next as FileViewMode);
                  }
                }}
                sx={{ height: 36 }}
              >
                <ToggleButton value="list" aria-label="列表视图">
                  <ViewListOutlinedIcon fontSize="small" />
                </ToggleButton>
                <ToggleButton value="grid" aria-label="网格视图">
                  <GridViewOutlinedIcon fontSize="small" />
                </ToggleButton>
              </ToggleButtonGroup>

              <Tooltip title="刷新目录">
                <IconButton
                  size="small"
                  onClick={() => void loadFolder(folderId, searchQuery)}
                  sx={{ border: 1, borderColor: 'divider', borderRadius: 2, width: 36, height: 36 }}
                >
                  <RefreshIcon fontSize="small" />
                </IconButton>
              </Tooltip>
            </Stack>
          </Paper>

          {downloadNote && <Alert severity="info">{downloadNote}</Alert>}
          {error && (
            <Alert severity="error" onClose={() => setError('')}>
              {error}
            </Alert>
          )}

          {/* File Area */}
          {loading ? (
            <Stack sx={{ py: 10, alignItems: 'center', justifyContent: 'center' }}>
              <CircularProgress size={32} />
            </Stack>
          ) : (
            <FileList
              folders={listing?.folders ?? []}
              files={listing?.files ?? []}
              viewMode={viewMode}
              sortField={sortField}
              sortOrder={sortOrder}
              downloadingFileId={downloadingId}
              onOpenFolder={(id) => {
                setSearchQuery('');
                setFolderId(id);
              }}
              onRenameFolder={(folder) => {
                setRenameTarget({ kind: 'folder', item: folder });
                setRenameValue(folder.name);
              }}
              onDeleteFolder={(folder) => setDeleteTarget({ kind: 'folder', item: folder })}
              onPreviewFile={(file) => setPreviewFile(file)}
              onDownloadFile={(file) => void handleDownloadFile(file)}
              onShareFolder={(folder) => setShareTarget({ type: 'folder', item: folder })}
            onShareFile={(file) => setShareTarget({ type: 'file', item: file })}
              onRenameFile={(file) => {
                setRenameTarget({ kind: 'file', item: file });
                setRenameValue(file.name);
              }}
              onMoveFile={(file) => void openMoveDialog(file)}
              onDeleteFile={(file) => setDeleteTarget({ kind: 'file', item: file })}
            />
          )}
        </Stack>
      </Box>

      {/* Create Folder Dialog */}
      <Dialog open={createFolderOpen} onClose={() => setCreateFolderOpen(false)} fullWidth maxWidth="xs">
        <form onSubmit={submitCreateFolder}>
          <DialogTitle>新建文件夹</DialogTitle>
          <DialogContent>
            <TextField
              autoFocus
              fullWidth
              size="small"
              label="文件夹名称"
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              sx={{ mt: 1 }}
            />
          </DialogContent>
          <DialogActions sx={{ px: 3, pb: 2 }}>
            <Button onClick={() => setCreateFolderOpen(false)} color="inherit">
              取消
            </Button>
            <Button type="submit" variant="contained" disabled={!newFolderName.trim()}>
              创建
            </Button>
          </DialogActions>
        </form>
      </Dialog>

      {/* Rename Dialog */}
      <Dialog open={Boolean(renameTarget)} onClose={() => setRenameTarget(null)} fullWidth maxWidth="xs">
        <form onSubmit={submitRename}>
          <DialogTitle>重命名</DialogTitle>
          <DialogContent>
            <TextField
              autoFocus
              fullWidth
              size="small"
              label="新名称"
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              sx={{ mt: 1 }}
            />
          </DialogContent>
          <DialogActions sx={{ px: 3, pb: 2 }}>
            <Button onClick={() => setRenameTarget(null)} color="inherit">
              取消
            </Button>
            <Button type="submit" variant="contained" disabled={!renameValue.trim()}>
              保存
            </Button>
          </DialogActions>
        </form>
      </Dialog>

      {/* Move File Dialog */}
      <Dialog open={Boolean(moveTarget)} onClose={() => setMoveTarget(null)} fullWidth maxWidth="xs">
        <DialogTitle>移动「{moveTarget?.name}」到</DialogTitle>
        <DialogContent dividers>
          <List dense disablePadding>
            <ListItemButton
              selected={moveParentId === null}
              onClick={() => setMoveParentId(null)}
            >
              <ListItemIcon sx={{ minWidth: 34 }}>
                <HomeOutlinedIcon fontSize="small" />
              </ListItemIcon>
              <ListItemText primary="根目录 (全部文件)" />
            </ListItemButton>
            {moveFolders.map((f) => (
              <ListItemButton
                key={f.id}
                selected={moveParentId === f.id}
                onClick={() => setMoveParentId(f.id)}
              >
                <ListItemIcon sx={{ minWidth: 34 }}>
                  <FolderOutlinedIcon fontSize="small" />
                </ListItemIcon>
                <ListItemText primary={f.name} />
              </ListItemButton>
            ))}
          </List>
        </DialogContent>
        <DialogActions sx={{ px: 3, py: 2 }}>
          <Button onClick={() => setMoveTarget(null)} color="inherit">
            取消
          </Button>
          <Button variant="contained" onClick={() => void submitMove()}>
            移动到此处
          </Button>
        </DialogActions>
      </Dialog>

      {/* Delete Confirmation Dialog */}
      <Dialog open={Boolean(deleteTarget)} onClose={() => setDeleteTarget(null)} fullWidth maxWidth="xs">
        <DialogTitle>确认删除</DialogTitle>
        <DialogContent>
          <Typography variant="body2" color="text.secondary">
            {deleteTarget?.kind === 'folder'
              ? `确定要删除文件夹「${deleteTarget.item.name}」及其中的所有内容吗？此操作不可撤销。`
              : `确定要永久删除文件「${deleteTarget?.item.name}」吗？此操作不可撤销。`}
          </Typography>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setDeleteTarget(null)} color="inherit">
            取消
          </Button>
          <Button variant="contained" color="error" onClick={() => void confirmDelete()}>
            确认删除
          </Button>
        </DialogActions>
      </Dialog>

      {/* File Preview Modal */}
      <FilePreviewModal
        open={Boolean(previewFile)}
        file={previewFile}
        siblings={listing?.files ?? []}
        onSelectFile={(f) => setPreviewFile(f as FileItem)}
        resolvePreviewUrl={(f) =>
          api.files.downloadUrl(f.id, {
            endpointId: selectedEndpointId || undefined,
            inline: true,
          })
        }
        onDownload={(f) => void handleDownloadFile(f as FileItem)}
        onClose={() => setPreviewFile(null)}
      />

      {/* Share Modal */}
      {shareTarget && <ShareModal target={shareTarget} onClose={() => setShareTarget(null)} />}

      {/* Floating Upload Queue */}
      <OfflineDownloadDialog
        open={offlineOpen}
        onClose={() => setOfflineOpen(false)}
        currentFolderId={folderId}
        currentFolderName={
          (listing?.breadcrumbs?.length ?? 0) > 0 ? listing!.breadcrumbs[listing!.breadcrumbs.length - 1]!.name : '全部文件（根目录）'
        }
        defaultDriver={driverChoice}
        onJobCompleted={() => void loadFolder(folderId, searchQuery)}
        onActiveCountChange={setOfflineActiveCount}
      />

      <UploadQueue
        tasks={uploadTasks}
        onPause={handlePauseUpload}
        onResume={handleResumeUpload}
        onCancel={handleCancelUpload}
        onRetry={handleRetryUpload}
        onRetryAllFailed={handleRetryAllFailed}
        onClearDone={handleClearDoneUploads}
      />

      <Snackbar
        open={Boolean(snack)}
        autoHideDuration={2500}
        onClose={() => setSnack('')}
        message={snack}
      />
    </AppShell>
  );
}
