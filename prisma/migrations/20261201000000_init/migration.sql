-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "DocumentStatus" AS ENUM ('UPLOADED', 'PROCESSING', 'DONE', 'FAILED');

-- CreateEnum
CREATE TYPE "ReviewState" AS ENUM ('NOT_REQUIRED', 'REQUIRED', 'APPROVED');

-- CreateEnum
CREATE TYPE "PageKind" AS ENUM ('PRINTED', 'HANDWRITTEN', 'MIXED', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "PageSource" AS ENUM ('OCR', 'PDF_TEXT_LAYER');

-- CreateEnum
CREATE TYPE "ExtractionSource" AS ENUM ('MODEL', 'HUMAN');

-- CreateTable
CREATE TABLE "Document" (
    "id" TEXT NOT NULL,
    "profile" TEXT NOT NULL DEFAULT 'generic',
    "status" "DocumentStatus" NOT NULL DEFAULT 'UPLOADED',
    "review" "ReviewState" NOT NULL DEFAULT 'REQUIRED',
    "originalPaths" TEXT[],
    "mimeTypes" TEXT[],
    "languageHints" TEXT[] DEFAULT ARRAY['am', 'en']::TEXT[],
    "requestedProvider" TEXT,
    "routingInfo" JSONB,
    "error" TEXT,
    "processingStartedAt" TIMESTAMP(3),
    "processingFinishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Document_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Page" (
    "id" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "imagePath" TEXT NOT NULL,
    "originalPath" TEXT,
    "kind" "PageKind" NOT NULL DEFAULT 'UNKNOWN',
    "languages" TEXT[],
    "legibility" TEXT,
    "source" "PageSource" NOT NULL DEFAULT 'OCR',
    "flags" TEXT[],
    "provider" TEXT,
    "latencyMs" INTEGER,
    "usage" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Page_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Extraction" (
    "id" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "source" "ExtractionSource" NOT NULL,
    "reviewerName" TEXT,
    "json" JSONB NOT NULL,
    "flags" TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Extraction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CatalogItem" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "nameAm" TEXT,
    "nameEn" TEXT,
    "unit" TEXT,
    "aliases" TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CatalogItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UnitAlias" (
    "id" TEXT NOT NULL,
    "alias" TEXT NOT NULL,
    "canonicalUnit" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UnitAlias_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Document_status_review_idx" ON "Document"("status", "review");

-- CreateIndex
CREATE INDEX "Document_profile_idx" ON "Document"("profile");

-- CreateIndex
CREATE UNIQUE INDEX "Page_documentId_number_key" ON "Page"("documentId", "number");

-- CreateIndex
CREATE UNIQUE INDEX "Extraction_documentId_version_key" ON "Extraction"("documentId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "CatalogItem_code_key" ON "CatalogItem"("code");

-- CreateIndex
CREATE UNIQUE INDEX "UnitAlias_alias_key" ON "UnitAlias"("alias");

-- AddForeignKey
ALTER TABLE "Page" ADD CONSTRAINT "Page_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "Document"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Extraction" ADD CONSTRAINT "Extraction_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "Document"("id") ON DELETE CASCADE ON UPDATE CASCADE;
