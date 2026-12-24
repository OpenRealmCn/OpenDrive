export async function readBodyToBytes(body: ReadableStream<Uint8Array> | ArrayBuffer): Promise<Uint8Array> {
  if (body instanceof ArrayBuffer) {
    return new Uint8Array(body);
  }
  const buf = await new Response(body).arrayBuffer();
  return new Uint8Array(buf);
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function adler32Decimal(bytes: Uint8Array): string {
  const MOD_ADLER = 65521;
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]!) % MOD_ADLER;
    b = (b + a) % MOD_ADLER;
  }
  return String(((b << 16) | a) >>> 0);
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function buildMultipartFormBody(
  fields: Array<{ name: string; value: string }>,
  fileField: { name: string; filename: string; contentType: string; bytes: Uint8Array }
): { body: Uint8Array; contentType: string } {
  const boundary = `----OpenDriveBoundary${crypto.randomUUID().replace(/-/g, '')}`;
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];

  for (const f of fields) {
    parts.push(
      enc.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"\r\n\r\n${f.value}\r\n`
      )
    );
  }
  parts.push(
    enc.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="${fileField.name}"; filename="${fileField.filename}"\r\nContent-Type: ${fileField.contentType}\r\n\r\n`
    )
  );
  parts.push(fileField.bytes);
  parts.push(enc.encode(`\r\n--${boundary}--\r\n`));

  const total = parts.reduce((s, p) => s + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return {
    body: out,
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}
