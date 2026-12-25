import type { FileItem, FileViewMode, FolderItem } from '@shared/types';
import BoltOutlinedIcon from '@mui/icons-material/BoltOutlined';
import CloudOffOutlinedIcon from '@mui/icons-material/CloudOffOutlined';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutlined';
import DownloadOutlinedIcon from '@mui/icons-material/DownloadOutlined';
import DriveFileMoveOutlinedIcon from '@mui/icons-material/DriveFileMoveOutlined';
import EditOutlinedIcon from '@mui/icons-material/EditOutlined';
import MoreVertIcon from '@mui/icons-material/MoreVert';
import ShareOutlinedIcon from '@mui/icons-material/ShareOutlined';
import VisibilityOutlinedIcon from '@mui/icons-material/VisibilityOutlined';
import Box from '@mui/material/Box';
import Card from '@mui/material/Card';
import CardActionArea from '@mui/material/CardActionArea';
import Chip from '@mui/material/Chip';
import Divider from '@mui/material/Divider';
import IconButton from '@mui/material/IconButton';
import ListItemIcon from '@mui/material/ListItemIcon';
import ListItemText from '@mui/material/ListItemText';
import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableContainer from '@mui/material/TableContainer';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import { alpha } from '@mui/material/styles';
import { useMemo, useState } from 'react';
import { formatBytes } from '../download/downloader';
import { FileIcon } from './FileIcon';

export type SortField = 'name' | 'size' | 'updatedAt';
export type SortOrder = 'asc' | 'desc';

interface Props {
  folders: FolderItem[];
  files: FileItem[];
  viewMode: FileViewMode;
  sortField: SortField;
  sortOrder: SortOrder;
  downloadingFileId: string | null;
  onOpenFolder: (folderId: string) => void;
  onShareFolder?: (folder: FolderItem) => void;
  onRenameFolder: (folder: FolderItem) => void;
  onDeleteFolder: (folder: FolderItem) => void;
  onPreviewFile?: (file: FileItem) => void;
  onDownloadFile: (file: FileItem) => void;
  onShareFile: (file: FileItem) => void;
  onPreheatFile?: (file: FileItem) => void;
  onRenameFile: (file: FileItem) => void;
  onMoveFile: (file: FileItem) => void;
  onDeleteFile: (file: FileItem) => void;
}

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleString('zh-CN', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

function driverBadge(driver: string): { label: string; color: 'primary' | 'info' | 'default' } {
  if (driver === 'r2') return { label: 'R2', color: 'primary' };
  if (driver === 'telegram') return { label: 'Telegram', color: 'info' };
  return { label: driver.toUpperCase(), color: 'default' };
}

type ActionTarget =
  | { kind: 'folder'; item: FolderItem }
  | { kind: 'file'; item: FileItem };

export function FileList({
  folders,
  files,
  viewMode,
  sortField,
  sortOrder,
  downloadingFileId,
  onOpenFolder,
  onShareFolder,
  onRenameFolder,
  onDeleteFolder,
  onPreviewFile,
  onDownloadFile,
  onShareFile,
  onPreheatFile,
  onRenameFile,
  onMoveFile,
  onDeleteFile,
}: Props) {
  const [menuState, setMenuState] = useState<{
    anchorEl: HTMLElement;
    target: ActionTarget;
  } | null>(null);

  const sortedFolders = useMemo(() => {
    const arr = [...folders];
    const dir = sortOrder === 'asc' ? 1 : -1;
    arr.sort((a, b) => {
      if (sortField === 'updatedAt') return (a.updatedAt - b.updatedAt) * dir;
      return a.name.localeCompare(b.name, 'zh-CN') * dir;
    });
    return arr;
  }, [folders, sortField, sortOrder]);

  const sortedFiles = useMemo(() => {
    const arr = [...files];
    const dir = sortOrder === 'asc' ? 1 : -1;
    arr.sort((a, b) => {
      if (sortField === 'size') return (a.size - b.size) * dir;
      if (sortField === 'updatedAt') return (a.updatedAt - b.updatedAt) * dir;
      return a.name.localeCompare(b.name, 'zh-CN') * dir;
    });
    return arr;
  }, [files, sortField, sortOrder]);

  const closeMenu = () => setMenuState(null);

  if (sortedFolders.length === 0 && sortedFiles.length === 0) {
    return (
      <Paper
        variant="outlined"
        sx={{
          py: 9,
          px: 3,
          textAlign: 'center',
          borderRadius: 3,
          borderStyle: 'dashed',
        }}
      >
        <CloudOffOutlinedIcon sx={{ fontSize: 48, color: 'text.disabled', mb: 1.5 }} />
        <Typography variant="subtitle1" color="text.primary" gutterBottom>
          当前目录为空
        </Typography>
        <Typography variant="body2" color="text.secondary">
          点击上方「上传文件」或直接将文件拖拽到此区域即可上传
        </Typography>
      </Paper>
    );
  }

  return (
    <>
      {viewMode === 'list' ? (
        <TableContainer component={Paper} variant="outlined" sx={{ borderRadius: 3, overflowX: 'auto' }}>
          <Table size="medium" sx={{ minWidth: 600 }}>
            <TableHead>
              <TableRow>
                <TableCell>名称</TableCell>
                <TableCell sx={{ width: 110 }}>存储引擎</TableCell>
                <TableCell sx={{ width: 110 }}>大小</TableCell>
                <TableCell sx={{ width: 170, display: { xs: 'none', md: 'table-cell' } }}>
                  修改时间
                </TableCell>
                <TableCell align="right" sx={{ width: 160 }}>
                  操作
                </TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {sortedFolders.map((folder) => (
                <TableRow
                  key={`folder-${folder.id}`}
                  hover
                  sx={{ cursor: 'pointer', '&:last-child td': { borderBottom: 0 } }}
                  onClick={() => onOpenFolder(folder.id)}
                >
                  <TableCell>
                    <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center' }}>
                      <FileIcon isFolder size="sm" />
                      <Typography variant="body2" noWrap sx={{ maxWidth: { xs: 180, sm: 360 }, fontWeight: 600 }}>
                        {folder.name}
                      </Typography>
                    </Stack>
                  </TableCell>
                  <TableCell>
                    <Typography variant="caption" color="text.secondary">
                      文件夹
                    </Typography>
                  </TableCell>
                  <TableCell>
                    <Typography variant="caption" color="text.secondary">
                      —
                    </Typography>
                  </TableCell>
                  <TableCell sx={{ display: { xs: 'none', md: 'table-cell' } }}>
                    <Typography variant="caption" color="text.secondary">
                      {formatTime(folder.updatedAt)}
                    </Typography>
                  </TableCell>
                  <TableCell align="right" onClick={(e) => e.stopPropagation()}>
                    <Tooltip title="重命名">
                      <IconButton size="small" onClick={() => onRenameFolder(folder)}>
                        <EditOutlinedIcon fontSize="small" />
                      </IconButton>
                    </Tooltip>
                    {onShareFolder && (
                      <Tooltip title="分享文件夹">
                        <IconButton size="small" onClick={() => onShareFolder(folder)}>
                          <ShareOutlinedIcon fontSize="small" />
                        </IconButton>
                      </Tooltip>
                    )}
                    <Tooltip title="删除">
                      <IconButton size="small" color="error" onClick={() => onDeleteFolder(folder)}>
                        <DeleteOutlineIcon fontSize="small" />
                      </IconButton>
                    </Tooltip>
                  </TableCell>
                </TableRow>
              ))}

              {sortedFiles.map((file) => {
                const badge = driverBadge(file.driver);
                const isDownloading = downloadingFileId === file.id;
                return (
                  <TableRow
                    key={`file-${file.id}`}
                    hover
                    onClick={() => onPreviewFile?.(file)}
                    sx={{
                      cursor: onPreviewFile ? 'pointer' : 'default',
                      '&:last-child td': { borderBottom: 0 },
                    }}
                  >
                    <TableCell>
                      <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center' }}>
                        <FileIcon name={file.name} mime={file.mime} size="sm" />
                        <Box sx={{ minWidth: 0 }}>
                          <Typography
                            variant="body2"
                            noWrap
                            sx={{ maxWidth: { xs: 180, sm: 360 }, fontWeight: 500 }}
                            title={file.name}
                          >
                            {file.name}
                          </Typography>
                        </Box>
                      </Stack>
                    </TableCell>
                    <TableCell>
                      <Chip
                        size="small"
                        label={badge.label}
                        color={badge.color}
                        variant="outlined"
                        sx={{ height: 22, fontSize: '0.72rem' }}
                      />
                    </TableCell>
                    <TableCell>
                      <Typography variant="body2" color="text.secondary" noWrap>
                        {formatBytes(file.size)}
                      </Typography>
                    </TableCell>
                    <TableCell sx={{ display: { xs: 'none', md: 'table-cell' } }}>
                      <Typography variant="caption" color="text.secondary" noWrap>
                        {formatTime(file.updatedAt)}
                      </Typography>
                    </TableCell>
                    <TableCell align="right" onClick={(e) => e.stopPropagation()}>
                      <Stack direction="row" spacing={0.25} sx={{ justifyContent: 'flex-end' }}>
                        {onPreviewFile && (
                          <Tooltip title="在线预览">
                            <IconButton size="small" onClick={() => onPreviewFile(file)}>
                              <VisibilityOutlinedIcon fontSize="small" />
                            </IconButton>
                          </Tooltip>
                        )}
                        <Tooltip title={isDownloading ? '下载中...' : '下载'}>
                          <span>
                            <IconButton
                              size="small"
                              color="primary"
                              disabled={isDownloading}
                              onClick={() => onDownloadFile(file)}
                            >
                              <DownloadOutlinedIcon fontSize="small" />
                            </IconButton>
                          </span>
                        </Tooltip>
                        <Tooltip title="创建分享">
                          <IconButton size="small" onClick={() => onShareFile(file)}>
                            <ShareOutlinedIcon fontSize="small" />
                          </IconButton>
                        </Tooltip>
                        <Tooltip title="更多操作">
                          <IconButton
                            size="small"
                            onClick={(e) =>
                              setMenuState({
                                anchorEl: e.currentTarget,
                                target: { kind: 'file', item: file },
                              })
                            }
                          >
                            <MoreVertIcon fontSize="small" />
                          </IconButton>
                        </Tooltip>
                      </Stack>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </TableContainer>
      ) : (
        <Box
          sx={{
            display: 'grid',
            gridTemplateColumns: {
              xs: 'repeat(2, minmax(0, 1fr))',
              sm: 'repeat(3, minmax(0, 1fr))',
              md: 'repeat(4, minmax(0, 1fr))',
              lg: 'repeat(5, minmax(0, 1fr))',
            },
            gap: 2,
          }}
        >
          {sortedFolders.map((folder) => (
            <Card
              key={`g-folder-${folder.id}`}
              sx={{
                position: 'relative',
                transition: 'border-color 0.15s, transform 0.15s',
                '&:hover': {
                  borderColor: 'primary.main',
                  transform: 'translateY(-1px)',
                },
              }}
            >
              <CardActionArea onClick={() => onOpenFolder(folder.id)} sx={{ p: 2 }}>
                <Stack spacing={1.5} sx={{ textAlign: 'center', pt: 0.5, alignItems: 'center' }}>
                  <FileIcon isFolder size="lg" />
                  <Box sx={{ width: '100%' }}>
                    <Typography variant="body2" noWrap title={folder.name} sx={{ fontWeight: 600 }}>
                      {folder.name}
                    </Typography>
                    <Typography variant="caption" color="text.secondary">
                      文件夹
                    </Typography>
                  </Box>
                </Stack>
              </CardActionArea>
              <IconButton
                size="small"
                onClick={(e) => {
                  e.stopPropagation();
                  setMenuState({
                    anchorEl: e.currentTarget,
                    target: { kind: 'folder', item: folder },
                  });
                }}
                sx={{ position: 'absolute', top: 6, right: 6 }}
              >
                <MoreVertIcon fontSize="small" />
              </IconButton>
            </Card>
          ))}

          {sortedFiles.map((file) => {
            const badge = driverBadge(file.driver);
            const isDownloading = downloadingFileId === file.id;
            return (
              <Card
                key={`g-file-${file.id}`}
                sx={{
                  position: 'relative',
                  transition: 'border-color 0.15s, transform 0.15s',
                  '&:hover': {
                    borderColor: 'primary.main',
                    transform: 'translateY(-1px)',
                  },
                }}
              >
                <CardActionArea
                  disabled={isDownloading}
                  onClick={() => (onPreviewFile ? onPreviewFile(file) : onDownloadFile(file))}
                  sx={{ p: 2 }}
                >
                  <Stack spacing={1.5} sx={{ textAlign: 'center', pt: 0.5, alignItems: 'center' }}>
                    <FileIcon name={file.name} mime={file.mime} size="lg" />
                    <Box sx={{ width: '100%' }}>
                      <Typography variant="body2" noWrap title={file.name} sx={{ fontWeight: 600 }}>
                        {file.name}
                      </Typography>
                      <Stack
                        direction="row"
                        spacing={0.75}
                        sx={{ mt: 0.5, alignItems: 'center', justifyContent: 'center' }}
                      >
                        <Typography variant="caption" color="text.secondary">
                          {formatBytes(file.size)}
                        </Typography>
                        <Box
                          component="span"
                          sx={{
                            px: 0.75,
                            py: 0.1,
                            borderRadius: 1,
                            fontSize: '0.65rem',
                            fontWeight: 600,
                            bgcolor: (theme) =>
                              alpha(
                                badge.color === 'info'
                                  ? theme.palette.info.main
                                  : theme.palette.primary.main,
                                0.12
                              ),
                            color: badge.color === 'info' ? 'info.main' : 'primary.main',
                          }}
                        >
                          {badge.label}
                        </Box>
                      </Stack>
                    </Box>
                  </Stack>
                </CardActionArea>
                <IconButton
                  size="small"
                  onClick={(e) => {
                    e.stopPropagation();
                    setMenuState({
                      anchorEl: e.currentTarget,
                      target: { kind: 'file', item: file },
                    });
                  }}
                  sx={{ position: 'absolute', top: 6, right: 6 }}
                >
                  <MoreVertIcon fontSize="small" />
                </IconButton>
              </Card>
            );
          })}
        </Box>
      )}

      <Menu
        anchorEl={menuState?.anchorEl ?? null}
        open={Boolean(menuState)}
        onClose={closeMenu}
        slotProps={{ paper: { sx: { minWidth: 160, borderRadius: 2 } } }}
      >
        {menuState?.target.kind === 'folder' && (
          <>
            <MenuItem
              onClick={() => {
                const item = menuState.target.item as FolderItem;
                closeMenu();
                onRenameFolder(item);
              }}
            >
              <ListItemIcon>
                <EditOutlinedIcon fontSize="small" />
              </ListItemIcon>
              <ListItemText>重命名</ListItemText>
            </MenuItem>
            <Divider />
            <MenuItem
              sx={{ color: 'error.main' }}
              onClick={() => {
                const item = menuState.target.item as FolderItem;
                closeMenu();
                onDeleteFolder(item);
              }}
            >
              <ListItemIcon sx={{ color: 'error.main' }}>
                <DeleteOutlineIcon fontSize="small" />
              </ListItemIcon>
              <ListItemText>删除文件夹</ListItemText>
            </MenuItem>
          </>
        )}

        {menuState?.target.kind === 'file' && (
          <>
            <MenuItem
              onClick={() => {
                const item = menuState.target.item as FileItem;
                closeMenu();
                onDownloadFile(item);
              }}
            >
              <ListItemIcon>
                <DownloadOutlinedIcon fontSize="small" />
              </ListItemIcon>
              <ListItemText>下载文件</ListItemText>
            </MenuItem>
            <MenuItem
              onClick={() => {
                const item = menuState.target.item as FileItem;
                closeMenu();
                onShareFile(item);
              }}
            >
              <ListItemIcon>
                <ShareOutlinedIcon fontSize="small" />
              </ListItemIcon>
              <ListItemText>创建分享</ListItemText>
            </MenuItem>
            {onPreheatFile && (
              <MenuItem
                onClick={() => {
                  const item = menuState.target.item as FileItem;
                  closeMenu();
                  onPreheatFile(item);
                }}
              >
                <ListItemIcon>
                  <BoltOutlinedIcon fontSize="small" />
                </ListItemIcon>
                <ListItemText>预热到 CDN</ListItemText>
              </MenuItem>
            )}
            <MenuItem
              onClick={() => {
                const item = menuState.target.item as FileItem;
                closeMenu();
                onRenameFile(item);
              }}
            >
              <ListItemIcon>
                <EditOutlinedIcon fontSize="small" />
              </ListItemIcon>
              <ListItemText>重命名</ListItemText>
            </MenuItem>
            <MenuItem
              onClick={() => {
                const item = menuState.target.item as FileItem;
                closeMenu();
                onMoveFile(item);
              }}
            >
              <ListItemIcon>
                <DriveFileMoveOutlinedIcon fontSize="small" />
              </ListItemIcon>
              <ListItemText>移动到...</ListItemText>
            </MenuItem>
            <Divider />
            <MenuItem
              sx={{ color: 'error.main' }}
              onClick={() => {
                const item = menuState.target.item as FileItem;
                closeMenu();
                onDeleteFile(item);
              }}
            >
              <ListItemIcon sx={{ color: 'error.main' }}>
                <DeleteOutlineIcon fontSize="small" />
              </ListItemIcon>
              <ListItemText>删除文件</ListItemText>
            </MenuItem>
          </>
        )}
      </Menu>
    </>
  );
}
