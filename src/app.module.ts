import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { ApiKeyGuard } from './common/guards/api-key.guard.js';
import { envSchema, type EnvConfig } from './config/env.schema.js';
import { DocumentsModule } from './documents/documents.module.js';
import { HealthModule } from './health/health.module.js';
import { MasterModule } from './master/master.module.js';
import { ObserveModule } from './observe.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { StorageModule } from './storage/storage.module.js';
import { UiModule } from './ui/ui.module.js';
import { VerificationModule } from './verification/verification.module.js';

@Module({
  imports: [
    ObserveModule.forRoot({
      enabled:
        process.env.NODE_ENV === 'production' &&
        Boolean(process.env.OBSERVE_APP_KEY),
      appKey: process.env.OBSERVE_APP_KEY ?? '',
      appSecret: process.env.OBSERVE_APP_SECRET ?? '',
      serviceId: 'ocr-service',
      http: {
        ignore: ['/health'],
      },
    }),
    ConfigModule.forRoot({
      isGlobal: true,
      validationSchema: envSchema,
    }),
    BullModule.forRootAsync({
      inject: [ConfigService],
      extraOptions: {
        manualRegistration:
          process.env.NODE_ENV === 'test' &&
          process.env.USE_REAL_REDIS !== 'true',
      },
      useFactory: (config: ConfigService<EnvConfig, true>) => ({
        connection: {
          host: config.get('REDIS_HOST', { infer: true }),
          port: config.get('REDIS_PORT', { infer: true }),
          password: config.get('REDIS_PASSWORD', { infer: true }) || undefined,
          maxRetriesPerRequest: null,
          lazyConnect:
            process.env.NODE_ENV === 'test' &&
            process.env.USE_REAL_REDIS !== 'true',
        },
      }),
    }),
    PrismaModule,
    StorageModule,
    HealthModule,
    DocumentsModule,
    MasterModule,
    VerificationModule,
    UiModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    ApiKeyGuard,
    {
      provide: APP_GUARD,
      useExisting: ApiKeyGuard,
    },
  ],
})
export class AppModule {}
