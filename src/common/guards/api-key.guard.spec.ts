import { UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Reflector } from '@nestjs/core';
import { describe, expect, it, vi } from 'vitest';
import type { EnvConfig } from '../../config/env.schema.js';
import { ApiKeyGuard } from './api-key.guard.js';

function createContext(
  headers: Record<string, string | undefined>,
): ExecutionContext {
  return {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({
      getRequest: () => ({ headers }),
    }),
  } as unknown as ExecutionContext;
}

describe('ApiKeyGuard', () => {
  const config = {
    get: vi.fn().mockReturnValue('expected-secret-key'),
  } as unknown as ConfigService<EnvConfig, true>;

  it('allows @Public() routes without an API key', () => {
    const reflector = {
      getAllAndOverride: vi.fn().mockReturnValue(true),
    } as unknown as Reflector;
    const guard = new ApiKeyGuard(reflector, config);

    expect(guard.canActivate(createContext({}))).toBe(true);
  });

  it('throws UnauthorizedException when x-api-key header is missing', () => {
    const reflector = {
      getAllAndOverride: vi.fn().mockReturnValue(false),
    } as unknown as Reflector;
    const guard = new ApiKeyGuard(reflector, config);

    expect(() => guard.canActivate(createContext({}))).toThrow(
      UnauthorizedException,
    );
  });

  it('throws UnauthorizedException when x-api-key header is wrong', () => {
    const reflector = {
      getAllAndOverride: vi.fn().mockReturnValue(false),
    } as unknown as Reflector;
    const guard = new ApiKeyGuard(reflector, config);

    expect(() =>
      guard.canActivate(createContext({ 'x-api-key': 'wrong-key' })),
    ).toThrow(UnauthorizedException);
  });

  it('allows requests with matching x-api-key header', () => {
    const reflector = {
      getAllAndOverride: vi.fn().mockReturnValue(false),
    } as unknown as Reflector;
    const guard = new ApiKeyGuard(reflector, config);

    expect(
      guard.canActivate(createContext({ 'x-api-key': 'expected-secret-key' })),
    ).toBe(true);
  });
});
