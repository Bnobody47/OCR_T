import { BadRequestException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { detectFileSignature } from './file-signature.js';

describe('detectFileSignature', () => {
  it('detects JPEG signature', () => {
    const buf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    expect(detectFileSignature(buf)).toEqual({
      kind: 'jpeg',
      mimeType: 'image/jpeg',
      ext: 'jpg',
    });
  });

  it('detects PNG signature', () => {
    const buf = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00,
    ]);
    expect(detectFileSignature(buf)).toEqual({
      kind: 'png',
      mimeType: 'image/png',
      ext: 'png',
    });
  });

  it('detects WebP signature', () => {
    const buf = Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'binary');
    expect(detectFileSignature(buf)).toEqual({
      kind: 'webp',
      mimeType: 'image/webp',
      ext: 'webp',
    });
  });

  it('detects PDF signature', () => {
    const buf = Buffer.from('%PDF-1.7\n', 'ascii');
    expect(detectFileSignature(buf)).toEqual({
      kind: 'pdf',
      mimeType: 'application/pdf',
      ext: 'pdf',
    });
  });

  it('rejects unknown file signatures', () => {
    const buf = Buffer.from('NOT_A_VALID_IMAGE', 'ascii');
    expect(() => detectFileSignature(buf)).toThrow(BadRequestException);
  });
});
