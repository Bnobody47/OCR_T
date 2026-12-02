export const STORAGE_SERVICE = Symbol('STORAGE_SERVICE');

export interface StorageService {
  save(key: string, data: Buffer): Promise<string>;
  read(key: string): Promise<Buffer>;
  exists(key: string): Promise<boolean>;
  getAbsolutePath(key: string): string;
}
