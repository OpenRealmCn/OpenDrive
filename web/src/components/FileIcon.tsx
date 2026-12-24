import AudioFileOutlinedIcon from '@mui/icons-material/AudioFileOutlined';
import CodeOutlinedIcon from '@mui/icons-material/CodeOutlined';
import DescriptionOutlinedIcon from '@mui/icons-material/DescriptionOutlined';
import FolderIcon from '@mui/icons-material/Folder';
import FolderZipOutlinedIcon from '@mui/icons-material/FolderZipOutlined';
import ImageOutlinedIcon from '@mui/icons-material/ImageOutlined';
import InsertDriveFileOutlinedIcon from '@mui/icons-material/InsertDriveFileOutlined';
import PictureAsPdfOutlinedIcon from '@mui/icons-material/PictureAsPdfOutlined';
import VideoFileOutlinedIcon from '@mui/icons-material/VideoFileOutlined';
import Box from '@mui/material/Box';
import { alpha } from '@mui/material/styles';

export type FileCategory =
  | 'folder'
  | 'image'
  | 'video'
  | 'audio'
  | 'archive'
  | 'pdf'
  | 'code'
  | 'doc'
  | 'generic';

const ARCHIVE_EXTS = new Set(['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'zst', 'dmg', 'iso']);
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif', 'heic']);
const VIDEO_EXTS = new Set(['mp4', 'mkv', 'webm', 'mov', 'avi', 'flv', 'wmv', 'm4v']);
const AUDIO_EXTS = new Set(['mp3', 'wav', 'flac', 'aac', 'ogg', 'm4a', 'opus']);
const CODE_EXTS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'go', 'rs', 'java', 'c', 'cpp', 'h',
  'json', 'yaml', 'yml', 'toml', 'xml', 'html', 'css', 'scss', 'sh', 'sql', 'md',
]);
const DOC_EXTS = new Set(['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'csv', 'rtf', 'epub']);

export function detectFileCategory(name: string, mime?: string): FileCategory {
  const ext = name.includes('.') ? name.split('.').pop()?.toLowerCase() ?? '' : '';
  const m = (mime || '').toLowerCase();
  if (m.startsWith('image/') || IMAGE_EXTS.has(ext)) return 'image';
  if (m.startsWith('video/') || VIDEO_EXTS.has(ext)) return 'video';
  if (m.startsWith('audio/') || AUDIO_EXTS.has(ext)) return 'audio';
  if (m === 'application/pdf' || ext === 'pdf') return 'pdf';
  if (ARCHIVE_EXTS.has(ext) || m.includes('zip') || m.includes('compressed') || m.includes('archive')) {
    return 'archive';
  }
  if (CODE_EXTS.has(ext) || m.includes('javascript') || m.includes('json')) return 'code';
  if (DOC_EXTS.has(ext) || m.startsWith('text/')) return 'doc';
  return 'generic';
}

const CATEGORY_COLOR: Record<FileCategory, string> = {
  folder: '#f59e0b',
  image: '#10b981',
  video: '#8b5cf6',
  audio: '#ec4899',
  archive: '#ea580c',
  pdf: '#ef4444',
  code: '#0284c7',
  doc: '#2563eb',
  generic: '#64748b',
};

interface Props {
  name?: string;
  mime?: string;
  isFolder?: boolean;
  size?: 'sm' | 'md' | 'lg';
}

export function FileIcon({ name = '', mime, isFolder = false, size = 'md' }: Props) {
  const category: FileCategory = isFolder ? 'folder' : detectFileCategory(name, mime);
  const color = CATEGORY_COLOR[category];
  const boxDim = size === 'sm' ? 30 : size === 'lg' ? 52 : 36;
  const iconFont = size === 'sm' ? 18 : size === 'lg' ? 28 : 20;

  const renderIcon = () => {
    const sx = { fontSize: iconFont, color };
    switch (category) {
      case 'folder':
        return <FolderIcon sx={sx} />;
      case 'image':
        return <ImageOutlinedIcon sx={sx} />;
      case 'video':
        return <VideoFileOutlinedIcon sx={sx} />;
      case 'audio':
        return <AudioFileOutlinedIcon sx={sx} />;
      case 'archive':
        return <FolderZipOutlinedIcon sx={sx} />;
      case 'pdf':
        return <PictureAsPdfOutlinedIcon sx={sx} />;
      case 'code':
        return <CodeOutlinedIcon sx={sx} />;
      case 'doc':
        return <DescriptionOutlinedIcon sx={sx} />;
      default:
        return <InsertDriveFileOutlinedIcon sx={sx} />;
    }
  };

  return (
    <Box
      sx={{
        width: boxDim,
        height: boxDim,
        borderRadius: size === 'lg' ? 2.5 : 2,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
        bgcolor: alpha(color, 0.12),
      }}
    >
      {renderIcon()}
    </Box>
  );
}
