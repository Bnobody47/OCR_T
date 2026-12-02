import { BadRequestException } from '@nestjs/common';

export type SupportedFileKind = 'jpeg' | 'png' | 'webp' | 'pdf';

export interface DetectedFileSignature {
  kind: SupportedFileKind;
  mimeType: string;
  ext: string;
}

export function detectFileSignature(buffer: Buffer): DetectedFileSignature {
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return { kind: 'jpeg', mimeType: 'image/jpeg', ext: 'jpg' };
  }

  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { kind: 'png', mimeType: 'image/png', ext: 'png' };
  }

  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { kind: 'webp', mimeType: 'image/webp', ext: 'webp' };
  }

  if (
    buffer.length >= 5 &&
    buffer.subarray(0, 5).toString('ascii') === '%PDF-'
  ) {
    return { kind: 'pdf', mimeType: 'application/pdf', ext: 'pdf' };
  }

  throw new BadRequestException(
    'Unsupported file format: expected JPEG, PNG, WebP, or PDF signature',
  );
}
