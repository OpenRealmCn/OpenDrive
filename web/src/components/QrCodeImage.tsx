import Box from '@mui/material/Box';
import QRCode from 'qrcode';
import { useEffect, useState } from 'react';

interface Props {
  value: string;
  size?: number;
  alt?: string;
}

export function QrCodeImage({ value, size = 180, alt = '二维码' }: Props) {
  const [dataUrl, setDataUrl] = useState<string>('');

  useEffect(() => {
    let alive = true;
    if (!value) {
      setDataUrl('');
      return;
    }
    QRCode.toDataURL(value, {
      width: size,
      margin: 1,
      errorCorrectionLevel: 'M',
    })
      .then((url) => {
        if (alive) setDataUrl(url);
      })
      .catch(() => {
        if (alive) setDataUrl('');
      });
    return () => {
      alive = false;
    };
  }, [value, size]);

  if (!dataUrl) return null;

  return (
    <Box
      component="img"
      src={dataUrl}
      alt={alt}
      sx={{
        width: size,
        height: size,
        borderRadius: 1.5,
        bgcolor: '#ffffff',
        p: 0.75,
        border: 1,
        borderColor: 'divider',
        display: 'block',
      }}
    />
  );
}
