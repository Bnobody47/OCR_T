import {
  StandardSchemaValidationPipe,
  type INestApplication,
} from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';

export function configureApp(app: INestApplication): void {
  app.useGlobalPipes(new StandardSchemaValidationPipe());
  app.enableShutdownHooks();

  const swaggerConfig = new DocumentBuilder()
    .setTitle('OCR Service API')
    .setDescription(
      'OCR and structured extraction service for Amharic and English documents',
    )
    .setVersion('0.1.0')
    .addApiKey({ type: 'apiKey', name: 'x-api-key', in: 'header' }, 'x-api-key')
    .build();

  const documentFactory = () => {
    const document = SwaggerModule.createDocument(app, swaggerConfig);
    document.paths['/docs-json'] = {
      get: {
        summary: 'OpenAPI JSON document',
        responses: {
          '200': { description: 'OpenAPI specification JSON' },
        },
      },
    };
    return document;
  };

  SwaggerModule.setup('docs', app, documentFactory);
}
