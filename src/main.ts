import { ConsoleLogger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { configureApp } from './app.setup.js';
import type { EnvConfig } from './config/env.schema.js';
import { ObserveInstrument } from './observe.js';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, {
    instrument: ObserveInstrument,
    logger: new ConsoleLogger({
      json: process.env.NODE_ENV === 'production',
      logLevels: ['log', 'warn', 'error', 'fatal'],
      redact: ['x-api-key', 'authorization', 'GEMINI_API_KEY'],
    }),
  });

  configureApp(app);

  const config = app.get(ConfigService<EnvConfig, true>);
  const port = config.get('PORT', { infer: true });
  await app.listen(port, '0.0.0.0');
  console.log(`OCR Workbench UI: http://localhost:${port}/ui`);
  console.log(`Swagger Docs:     http://localhost:${port}/docs`);
}

await bootstrap();
