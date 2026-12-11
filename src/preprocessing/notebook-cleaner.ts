import sharp from 'sharp';

export interface InkLineBand {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface CroppedInkLine {
  lineNumber: number;
  buffer: Buffer;
  width: number;
  height: number;
  box: [number, number, number, number];
}

export interface NotebookCleanResult {
  buffer: Buffer;
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
  lineBandsDetected: number;
  ruledRowsSuppressed: number;
}

export interface ExtractedInkLinesResult extends NotebookCleanResult {
  lines: CroppedInkLine[];
}

function hasStrong8Neighbor(
  buf: Buffer,
  w: number,
  h: number,
  x: number,
  y: number,
  thresh = 205,
): boolean {
  const y0 = Math.max(0, y - 1);
  const y1 = Math.min(h - 1, y + 1);
  const x0 = Math.max(0, x - 1);
  const x1 = Math.min(w - 1, x + 1);
  for (let ny = y0; ny <= y1; ny++) {
    const off = ny * w;
    for (let nx = x0; nx <= x1; nx++) {
      if (nx === x && ny === y) continue;
      if (buf[off + nx] < thresh) return true;
    }
  }
  return false;
}

/**
 * Clears solid or slightly slanted vertical desk edges / margin lines hugging outer left/right edges
 * while keeping pixels that form horizontal text strokes extending inward.
 */
function suppressOuterVerticalBorders(buf: Buffer, w: number, h: number): void {
  const marginCols = Math.floor(w * 0.16);
  if (marginCols < 6 || h < 40) return;

  // Check ±3px horizontally so slanted notebook/desk edges up to ~6° still register
  const isBorderColWindow = (xCenter: number): boolean => {
    const x0 = Math.max(0, xCenter - 3);
    const x1 = Math.min(w - 1, xCenter + 3);
    let dark = 0;
    for (let y = 0; y < h; y++) {
      const off = y * w;
      for (let x = x0; x <= x1; x++) {
        if (buf[off + x] < 200) {
          dark++;
          break;
        }
      }
    }
    return dark / h >= 0.28;
  };

  const clearSide = (startCol: number, endCol: number, inwardStep: 1 | -1) => {
    const borderMask = new Uint8Array(w);
    for (let x = startCol; x < endCol; x++) {
      if (isBorderColWindow(x)) borderMask[x] = 1;
    }
    for (let x = startCol; x < endCol; x++) {
      if (!borderMask[x]) continue;
      for (let y = 0; y < h; y++) {
        const idx = y * w + x;
        if (buf[idx] >= 220) continue;
        const innerCheck = x + inwardStep * 10;
        const keepText =
          innerCheck >= 0 &&
          innerCheck < w &&
          buf[y * w + x + inwardStep * 7] < 185 &&
          buf[y * w + innerCheck] < 185;
        if (!keepText) buf[idx] = 255;
      }
    }
  };

  clearSide(0, marginCols, 1);
  clearSide(w - marginCols, w, -1);
}

/**
 * Estimates dominant near-horizontal line skew angle in degrees (-6..+6)
 * using variance of horizontal projection sums on a downsampled ink mask.
 * Positive returned degrees indicate downward-right slope (clockwise tilt),
 * which `sharp.rotate(-deg)` counter-rotates back to level horizontal.
 */
function estimateSkewDeg(buf: Buffer, w: number, h: number): number {
  const workW = Math.min(480, w);
  const workH = Math.max(24, Math.round((h * workW) / Math.max(1, w)));
  const scaleX = w / workW;
  const scaleY = h / workH;

  const points: Array<[number, number]> = [];
  const xMin = Math.floor(workW * 0.04);
  const xMax = Math.ceil(workW * 0.96);
  const yMin = Math.floor(workH * 0.03);
  const yMax = Math.ceil(workH * 0.97);
  const cx = workW / 2;

  for (let wy = yMin; wy < yMax; wy++) {
    const sy = Math.min(h - 1, Math.floor(wy * scaleY));
    const rowOff = sy * w;
    for (let wx = xMin; wx < xMax; wx++) {
      const sx = Math.min(w - 1, Math.floor(wx * scaleX));
      if (buf[rowOff + sx] < 210) {
        points.push([wx - cx, wy]);
      }
    }
  }

  if (points.length < 150) return 0;

  const projH = workH + Math.ceil(workW * 0.25);
  const offset = Math.floor(workW * 0.125);
  const proj = new Float32Array(projH);

  const scoreAngle = (deg: number): number => {
    proj.fill(0);
    const slope = Math.tan((deg * Math.PI) / 180);
    for (let i = 0; i < points.length; i++) {
      const yIdx = Math.round(points[i][1] - points[i][0] * slope) + offset;
      if (yIdx >= 0 && yIdx < projH) proj[yIdx]++;
    }
    let energy = 0;
    for (let y = 0; y < projH; y++) {
      const v = proj[y];
      energy += v * v;
    }
    return energy;
  };

  let bestDeg = 0;
  let bestScore = scoreAngle(0);
  for (let deg = -6.0; deg <= 6.001; deg += 0.25) {
    const s = scoreAngle(deg);
    if (s > bestScore) {
      bestScore = s;
      bestDeg = deg;
    }
  }

  for (let deg = bestDeg - 0.3; deg <= bestDeg + 0.301; deg += 0.05) {
    const clamped = Math.max(-6, Math.min(6, deg));
    const s = scoreAngle(clamped);
    if (s > bestScore) {
      bestScore = s;
      bestDeg = clamped;
    }
  }

  return Math.abs(bestDeg) >= 0.15 ? bestDeg : 0;
}

/**
 * Suppresses horizontal or gently curving notebook rulings across ~110px wide vertical strips,
 * using 3-row occupancy and cross-strip continuity while preserving crossing pen strokes.
 */
function suppressHorizontalRulings(
  cleaned: Buffer,
  w: number,
  h: number,
): { lineCleared: Buffer; ruledRowsSuppressed: number } {
  const stripCount = Math.max(2, Math.min(24, Math.round(w / 110)));
  const stripW = Math.ceil(w / stripCount);
  const candidateRows: boolean[][] = [];

  for (let s = 0; s < stripCount; s++) {
    const sx0 = s * stripW;
    const sx1 = Math.min(w, sx0 + stripW);
    const sw = sx1 - sx0;
    const flags = Array.from({ length: h }, () => false);
    if (sw < 24) {
      candidateRows.push(flags);
      continue;
    }

    for (let y = 0; y < h; y++) {
      const yPrev = Math.max(0, y - 1) * w;
      const yCurr = y * w;
      const yNext = Math.min(h - 1, y + 1) * w;
      let dark3 = 0;
      for (let x = sx0; x < sx1; x++) {
        if (
          cleaned[yPrev + x] < 218 ||
          cleaned[yCurr + x] < 218 ||
          cleaned[yNext + x] < 218
        ) {
          dark3++;
        }
      }
      if (dark3 / sw >= 0.5) flags[y] = true;
    }
    candidateRows.push(flags);
  }

  // Confirm ruling candidates via adjacent strip alignment (±5 rows) or very strong single-strip density
  const confirmedRows: boolean[][] = candidateRows.map((flags, s) =>
    flags.map((hit, y) => {
      if (!hit) return false;
      const y0 = Math.max(0, y - 5);
      const y1 = Math.min(h - 1, y + 5);
      for (const ns of [s - 1, s + 1]) {
        if (ns < 0 || ns >= stripCount) continue;
        for (let ny = y0; ny <= y1; ny++) {
          if (candidateRows[ns][ny]) return true;
        }
      }
      // Re-check strict coverage when isolated at outer strips
      const sx0 = s * stripW;
      const sx1 = Math.min(w, sx0 + stripW);
      let strictDark = 0;
      for (let x = sx0; x < sx1; x++) {
        if (cleaned[y * w + x] < 215) strictDark++;
      }
      return strictDark / Math.max(1, sx1 - sx0) >= 0.72;
    }),
  );

  const lineCleared = Buffer.from(cleaned);
  let ruledRowsSuppressed = 0;
  const maxRuleThickness = Math.max(16, Math.round(h * 0.008));

  for (let s = 0; s < stripCount; s++) {
    const sx0 = s * stripW;
    const sx1 = Math.min(w, sx0 + stripW);
    const flags = confirmedRows[s];
    let y = 0;
    while (y < h) {
      if (!flags[y]) {
        y++;
        continue;
      }
      const rTop = y;
      while (y + 1 < h && flags[y + 1]) y++;
      const rBot = y;
      y++;

      if (rBot - rTop + 1 > maxRuleThickness) continue;
      ruledRowsSuppressed += rBot - rTop + 1;

      const eraseTop = Math.max(0, rTop - 2);
      const eraseBot = Math.min(h - 1, rBot + 2);

      for (let x = sx0; x < sx1; x++) {
        let hasInkInBand = false;
        for (let ry = eraseTop; ry <= eraseBot; ry++) {
          if (cleaned[ry * w + x] < 225) {
            hasInkInBand = true;
            break;
          }
        }
        if (!hasInkInBand) continue;

        let hasVerticalInk = false;
        const xStart = Math.max(0, x - 1);
        const xEnd = Math.min(w - 1, x + 1);
        let verticalHits = 0;
        for (let dy = 3; dy <= 9 && !hasVerticalInk; dy++) {
          const yAbove = rTop - dy;
          if (yAbove >= 0) {
            const off = yAbove * w;
            for (let nx = xStart; nx <= xEnd; nx++) {
              if (cleaned[off + nx] < 175) {
                verticalHits++;
                break;
              }
            }
          }
          const yBelow = rBot + dy;
          if (yBelow < h) {
            const off = yBelow * w;
            for (let nx = xStart; nx <= xEnd; nx++) {
              if (cleaned[off + nx] < 175) {
                verticalHits++;
                break;
              }
            }
          }
          if (verticalHits >= 2) hasVerticalInk = true;
        }

        if (!hasVerticalInk) {
          for (let ry = eraseTop; ry <= eraseBot; ry++) {
            lineCleared[ry * w + x] = 255;
          }
        }
      }

      // Bridge tiny 1..3px horizontal breaks inside glyph bases flanked closely on both sides
      // by surviving vertical stroke columns (prevents broken loops without restoring ruled lines)
      const bandColSurvives = (cx: number): boolean => {
        if (cx < 0 || cx >= w) return false;
        for (let ry = eraseTop; ry <= eraseBot; ry++) {
          if (lineCleared[ry * w + cx] < 175) return true;
        }
        return false;
      };

      for (let x = sx0 + 1; x < sx1 - 1; x++) {
        if (bandColSurvives(x)) continue;
        const leftHit = bandColSurvives(x - 1) || bandColSurvives(x - 2);
        const rightHit = bandColSurvives(x + 1) || bandColSurvives(x + 2);
        if (!leftHit || !rightHit) continue;
        for (let ry = eraseTop; ry <= eraseBot; ry++) {
          if (cleaned[ry * w + x] < 205) {
            lineCleared[ry * w + x] = cleaned[ry * w + x];
          }
        }
      }
    }
  }

  return { lineCleared, ruledRowsSuppressed };
}

/**
 * Isolates genuine text line bands from cleaned ink buffers, trimming horizontal outlier specks
 * and rejecting residual flat horizontal rulings or faint noise strips.
 */
function detectCleanTextBands(
  lineCleared: Buffer,
  w: number,
  h: number,
): InkLineBand[] {
  const marginX = Math.max(6, Math.floor(w * 0.02));
  const marginY = Math.max(6, Math.floor(h * 0.018));
  const rowInkCounts = new Uint32Array(h);

  for (let y = marginY; y < h - marginY; y++) {
    let cnt = 0;
    const rowOff = y * w;
    for (let x = marginX; x < w - marginX; x++) {
      if (
        lineCleared[rowOff + x] < 195 &&
        hasStrong8Neighbor(lineCleared, w, h, x, y, 208)
      ) {
        cnt++;
      }
    }
    rowInkCounts[y] = cnt;
  }

  const minRowInk = Math.max(8, Math.floor(w * 0.003));
  const rawBands: Array<{ top: number; bottom: number }> = [];
  let inBand = false;
  let bandTop = 0;
  let gapRows = 0;
  const maxLineInternalGap = Math.max(10, Math.round(h * 0.007));

  for (let y = marginY; y < h - marginY; y++) {
    if (rowInkCounts[y] >= minRowInk) {
      if (!inBand) {
        inBand = true;
        bandTop = y;
      }
      gapRows = 0;
    } else if (inBand) {
      gapRows++;
      if (gapRows > maxLineInternalGap) {
        const bandBottom = y - gapRows;
        if (bandBottom - bandTop >= 14) {
          rawBands.push({ top: bandTop, bottom: bandBottom });
        }
        inBand = false;
        gapRows = 0;
      }
    }
  }
  if (inBand) {
    const bandBottom = h - marginY - 1;
    if (bandBottom - bandTop >= 14) {
      rawBands.push({ top: bandTop, bottom: bandBottom });
    }
  }

  const colInk = new Uint16Array(w);
  const validBands: InkLineBand[] = [];
  const xClusterGap = Math.max(110, Math.round(w * 0.08));
  const valleySplitMinH = Math.max(96, Math.round(h * 0.065));

  const analyzeAndPushBand = (
    top: number,
    bottom: number,
    allowSplitDepth = 0,
  ): void => {
    const bh = bottom - top + 1;
    if (bh < 14) return;

    colInk.fill(0);
    let activeRows = 0;
    let totalDark = 0;

    for (let y = top; y <= bottom; y++) {
      const rowOff = y * w;
      let rowStrong = 0;
      for (let x = marginX; x < w - marginX; x++) {
        if (
          lineCleared[rowOff + x] < 192 &&
          hasStrong8Neighbor(lineCleared, w, h, x, y, 205)
        ) {
          colInk[x]++;
          totalDark++;
          rowStrong++;
        }
      }
      if (rowStrong >= 6) activeRows++;
    }

    if (totalDark < 80 || activeRows < Math.max(16, Math.round(h * 0.009))) {
      return;
    }

    // Group horizontal active columns into clusters so isolated edge specks don't stretch the crop wide
    const clusters: Array<{ left: number; right: number; dark: number }> = [];
    let cLeft = -1;
    let cRight = -1;
    let cDark = 0;
    let cGap = 0;

    for (let x = marginX; x < w - marginX; x++) {
      const px = colInk[x];
      if (px >= 2) {
        if (cLeft === -1) {
          cLeft = x;
          cRight = x;
          cDark = px;
        } else {
          cRight = x;
          cDark += px;
        }
        cGap = 0;
      } else if (cLeft !== -1) {
        cGap++;
        if (cGap > xClusterGap) {
          clusters.push({ left: cLeft, right: cRight, dark: cDark });
          cLeft = -1;
          cRight = -1;
          cDark = 0;
          cGap = 0;
        }
      }
    }
    if (cLeft !== -1) {
      clusters.push({ left: cLeft, right: cRight, dark: cDark });
    }
    if (clusters.length === 0) return;

    // Reject narrow outer-edge vertical border artifacts (tall narrow stripes near margins)
    // and sparse outer-margin border fragments separated by blank paper gaps
    const nonBorderClusters = clusters.filter((c) => {
      const cw = c.right - c.left + 1;
      const inOuterMargin = c.left < w * 0.08 || c.right > w * 0.84;
      if (inOuterMargin && cw < Math.max(85, w * 0.05) && bh > cw * 1.1) {
        return false;
      }
      return true;
    });
    if (nonBorderClusters.length === 0) return;

    const pool = nonBorderClusters;
    const maxClusterDark = Math.max(...pool.map((c) => c.dark));
    const significant = pool.filter((c) => {
      const inOuterGutter = c.right < w * 0.1 || c.left > w * 0.82;
      const minFrac = inOuterGutter ? 0.25 : 0.07;
      return (
        c.dark >= Math.max(50, maxClusterDark * minFrac) &&
        c.right - c.left + 1 >= 8
      );
    });
    const chosen = significant.length > 0 ? significant : pool;

    const minX = Math.min(...chosen.map((c) => c.left));
    const maxX = Math.max(...chosen.map((c) => c.right));
    const keptDark = chosen.reduce((acc, c) => acc + c.dark, 0);

    // If tall band still contains multiple vertically separated text lines inside [minX..maxX], split at valley
    if (bh >= valleySplitMinH && allowSplitDepth < 3) {
      const innerRowCounts = new Uint32Array(bh);
      let maxRow = 0;
      for (let y = top; y <= bottom; y++) {
        let cnt = 0;
        const off = y * w;
        for (let x = minX; x <= maxX; x++) {
          if (
            lineCleared[off + x] < 192 &&
            hasStrong8Neighbor(lineCleared, w, h, x, y, 205)
          ) {
            cnt++;
          }
        }
        innerRowCounts[y - top] = cnt;
        if (cnt > maxRow) maxRow = cnt;
      }

      const minPartRows = Math.max(28, Math.round(bh * 0.22));
      if (maxRow >= 12 && bh >= minPartRows * 2 + 4) {
        let bestSplitOffset = -1;
        let lowestRatio = Infinity;
        for (let r = minPartRows; r <= bh - minPartRows; r++) {
          let peakAbove = 0;
          let peakBelow = 0;
          for (let k = Math.max(0, r - 60); k < r; k++) {
            if (innerRowCounts[k] > peakAbove) peakAbove = innerRowCounts[k];
          }
          for (let k = r + 1; k < Math.min(bh, r + 60); k++) {
            if (innerRowCounts[k] > peakBelow) peakBelow = innerRowCounts[k];
          }
          const lowerPeak = Math.min(peakAbove, peakBelow);
          if (lowerPeak < 12) continue;
          const ratio = innerRowCounts[r] / lowerPeak;
          if (ratio <= 0.14 && ratio < lowestRatio) {
            lowestRatio = ratio;
            bestSplitOffset = r;
          }
        }

        if (bestSplitOffset !== -1) {
          const splitY = top + bestSplitOffset;
          analyzeAndPushBand(top, splitY - 1, allowSplitDepth + 1);
          analyzeAndPushBand(splitY + 1, bottom, allowSplitDepth + 1);
          return;
        }
      }
    }

    let activeCols = 0;
    for (let x = minX; x <= maxX; x++) {
      if (colInk[x] >= 2) activeCols++;
    }

    const bw = maxX - minX + 1;
    const avgVertMassPerCol = activeCols > 0 ? keptDark / activeCols : 0;
    const inkPerWidthPx = keptDark / Math.max(1, bw);

    // Reject flat horizontal ruled remnants (~1.5..4.5px per active col) and wispy edge noise
    if (bw < 24 || avgVertMassPerCol < 5.5 || inkPerWidthPx < 1.8) {
      return;
    }

    validBands.push({
      top: Math.max(0, top - 6),
      bottom: Math.min(h - 1, bottom + 6),
      left: Math.max(0, minX - 18),
      right: Math.min(w - 1, maxX + 18),
    });
  };

  for (const band of rawBands) {
    analyzeAndPushBand(band.top, band.bottom);
  }

  return validBands;
}

/**
 * Deterministic 0-AI preprocessing for handwritten/printed pages on ruled paper:
 * 1. Low-pass background subtraction removes uneven phone shadows/grain.
 * 2. Outer desk/margin suppression + skew alignment levels tilted ruled notebook paper.
 * 3. Cross-strip confirmed horizontal ruled-line suppression erases rulings
 *    while preserving pen strokes crossing those lines.
 * 4. Row/column-clustered projection isolates real text lines and exports padded single-line PNGs.
 */
export async function extractCleanInkLines(
  sourceBuffer: Buffer,
): Promise<ExtractedInkLinesResult> {
  const oriented = sharp(sourceBuffer).rotate();
  const meta = await oriented.metadata();
  const srcW = meta.width ?? 0;
  const srcH = meta.height ?? 0;
  const longest = Math.max(srcW, srcH);

  let pipeline = oriented;
  if (longest > 0 && longest < 2000) {
    const scale = Math.min(3, Math.ceil(2200 / longest));
    pipeline = oriented.resize({
      width: srcW * scale,
      height: srcH * scale,
      fit: 'inside',
      kernel: sharp.kernel.lanczos3,
    });
  } else if (longest > 2600) {
    pipeline = oriented.resize({
      width: 2600,
      height: 2600,
      fit: 'inside',
    });
  }

  const { data: rawRgb, info } = await pipeline
    .flatten({ background: { r: 255, g: 255, b: 255 } })
    .removeAlpha()
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });

  let w = info.width;
  let h = info.height;
  const pixelCount = w * h;

  // Keep darkest RGB channel so blue & black ink both stand out from cream/white paper
  const minGray = Buffer.allocUnsafe(pixelCount);
  for (let i = 0; i < pixelCount; i++) {
    const o = i * 3;
    minGray[i] = Math.min(rawRgb[o], rawRgb[o + 1], rawRgb[o + 2]);
  }

  // Local low-pass background estimate removes uneven phone shadows while preserving pen ink
  const bg = await sharp(minGray, {
    raw: { width: w, height: h, channels: 1 },
  })
    .toColourspace('b-w')
    .blur(26)
    .raw()
    .toBuffer();

  const diffs = new Int16Array(pixelCount);
  const strongMask = new Uint8Array(pixelCount);
  for (let i = 0; i < pixelCount; i++) {
    const d = bg[i] - minGray[i];
    diffs[i] = d;
    if (d >= 40) strongMask[i] = 1;
  }

  let cleaned = Buffer.alloc(pixelCount, 255);
  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      const idx = rowOff + x;
      const d = diffs[idx];
      if (d < 24) continue;
      let keep = strongMask[idx] === 1;
      if (!keep) {
        const y0 = Math.max(0, y - 2);
        const y1 = Math.min(h - 1, y + 2);
        const x0 = Math.max(0, x - 2);
        const x1 = Math.min(w - 1, x + 2);
        for (let ny = y0; ny <= y1 && !keep; ny++) {
          const nOff = ny * w;
          for (let nx = x0; nx <= x1; nx++) {
            if (strongMask[nOff + nx]) {
              keep = true;
              break;
            }
          }
        }
      }
      if (keep) {
        cleaned[idx] = Math.max(
          0,
          Math.min(255, Math.round(255 - (d - 18) * 4.5)),
        );
      }
    }
  }

  suppressOuterVerticalBorders(cleaned, w, h);

  // Align tilted camera paper so ruled lines and text sit horizontal before line suppression
  const skewDeg = estimateSkewDeg(cleaned, w, h);
  if (skewDeg !== 0) {
    const rotated = await sharp(cleaned, {
      raw: { width: w, height: h, channels: 1 },
    })
      .toColourspace('b-w')
      .rotate(-skewDeg, { background: { r: 255, g: 255, b: 255 } })
      .raw()
      .toBuffer({ resolveWithObject: true });
    cleaned = rotated.data;
    w = rotated.info.width;
    h = rotated.info.height;
    suppressOuterVerticalBorders(cleaned, w, h);
  }

  const { lineCleared, ruledRowsSuppressed } = suppressHorizontalRulings(
    cleaned,
    w,
    h,
  );
  const validBands = detectCleanTextBands(lineCleared, w, h);

  if (validBands.length === 0) {
    const fullPng = await sharp(lineCleared, {
      raw: { width: w, height: h, channels: 1 },
    })
      .toColourspace('b-w')
      .png()
      .toBuffer();
    const outW = srcW || w;
    const outH = srcH || h;
    return {
      buffer: fullPng,
      width: w,
      height: h,
      sourceWidth: outW,
      sourceHeight: outH,
      lineBandsDetected: 0,
      ruledRowsSuppressed,
      lines: [
        {
          lineNumber: 1,
          buffer: fullPng,
          width: w,
          height: h,
          box: [0, 0, outW, outH],
        },
      ],
    };
  }

  const scaleX = srcW > 0 ? srcW / w : 1;
  const scaleY = srcH > 0 ? srcH / h : 1;
  const linePadX = 28;
  const linePadY = 14;
  const lines: CroppedInkLine[] = [];

  for (let idx = 0; idx < validBands.length; idx++) {
    const b = validBands[idx];
    const bw = b.right - b.left + 1;
    const bh = b.bottom - b.top + 1;
    const cropW = bw + linePadX * 2;
    const cropH = bh + linePadY * 2;
    const cropRaw = Buffer.alloc(cropW * cropH, 255);
    for (let y = 0; y < bh; y++) {
      const srcOff = (b.top + y) * w + b.left;
      const dstOff = (linePadY + y) * cropW + linePadX;
      lineCleared.copy(cropRaw, dstOff, srcOff, srcOff + bw);
    }
    const linePng = await sharp(cropRaw, {
      raw: { width: cropW, height: cropH, channels: 1 },
    })
      .toColourspace('b-w')
      .png()
      .toBuffer();

    lines.push({
      lineNumber: idx + 1,
      buffer: linePng,
      width: cropW,
      height: cropH,
      box: [
        Math.round(b.left * scaleX),
        Math.round(b.top * scaleY),
        Math.max(1, Math.round(bw * scaleX)),
        Math.max(1, Math.round(bh * scaleY)),
      ],
    });
  }

  const padX = 40;
  const padBetween = 44;
  let canvasW = 0;
  let canvasH = padBetween;
  for (const b of validBands) {
    canvasW = Math.max(canvasW, b.right - b.left + 1 + padX * 2);
    canvasH += b.bottom - b.top + 1 + padBetween;
  }

  const stitched = Buffer.alloc(canvasW * canvasH, 255);
  let cursorY = padBetween;
  for (const b of validBands) {
    const bw = b.right - b.left + 1;
    const bh = b.bottom - b.top + 1;
    for (let y = 0; y < bh; y++) {
      const srcOff = (b.top + y) * w + b.left;
      const dstOff = (cursorY + y) * canvasW + padX;
      lineCleared.copy(stitched, dstOff, srcOff, srcOff + bw);
    }
    cursorY += bh + padBetween;
  }

  const stitchedPng = await sharp(stitched, {
    raw: { width: canvasW, height: canvasH, channels: 1 },
  })
    .toColourspace('b-w')
    .png()
    .toBuffer();

  return {
    buffer: stitchedPng,
    width: canvasW,
    height: canvasH,
    sourceWidth: srcW || w,
    sourceHeight: outOrSrc(srcH, h),
    lineBandsDetected: validBands.length,
    ruledRowsSuppressed,
    lines,
  };
}

function outOrSrc(srcVal: number, curVal: number): number {
  return srcVal || curVal;
}

export async function cleanNotebookPage(
  sourceBuffer: Buffer,
): Promise<NotebookCleanResult> {
  const { lines: _lines, ...cleanSummary } =
    await extractCleanInkLines(sourceBuffer);
  return cleanSummary;
}
