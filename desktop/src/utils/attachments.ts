import type { AttachmentUploadRequest, UploadedAttachment } from '../types/protocol';

export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(reader.error || new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

export async function extractFilesFromClipboard(
  clipboardData: DataTransfer | null,
): Promise<AttachmentUploadRequest[]> {
  if (!clipboardData) return [];
  const results: AttachmentUploadRequest[] = [];
  const items = Array.from(clipboardData.items ?? []);
  for (const item of items) {
    if (item.kind === 'file') {
      const file = item.getAsFile();
      if (!file) continue;
      const base64 = await fileToBase64(file);
      const ext = (file.type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '');
      results.push({
        filename: file.name || `pasted-${Date.now()}.${ext}`,
        mime_type: file.type || 'image/png',
        data_base64: base64,
      });
    }
  }
  return results;
}

export async function extractFilesFromDrop(
  dataTransfer: DataTransfer | null,
): Promise<AttachmentUploadRequest[]> {
  if (!dataTransfer?.files?.length) return [];
  const results: AttachmentUploadRequest[] = [];
  for (const file of Array.from(dataTransfer.files)) {
    const base64 = await fileToBase64(file);
    results.push({
      filename: file.name,
      mime_type: file.type || 'application/octet-stream',
      data_base64: base64,
    });
  }
  return results;
}

export async function uploadAttachmentList(
  requests: AttachmentUploadRequest[],
  uploader: (req: AttachmentUploadRequest) => Promise<UploadedAttachment>,
): Promise<UploadedAttachment[]> {
  const uploaded: UploadedAttachment[] = [];
  for (const req of requests) {
    const res = await uploader(req);
    uploaded.push({
      ...res,
      preview_data_url:
        res.preview_data_url ||
        (req.mime_type.startsWith('image/')
          ? `data:${req.mime_type};base64,${req.data_base64}`
          : undefined),
    });
  }
  return uploaded;
}
