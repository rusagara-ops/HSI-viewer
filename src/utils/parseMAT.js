/**
 * MATLAB Level 5 .mat file parser for HSI hyperspectral data.
 *
 * Reads 3D numeric arrays directly into TypedArrays, skipping the nested-array
 * approach of mat-for-js which is too slow and memory-heavy for large HSI cubes.
 *
 * Supports:
 *   - MATLAB v6 / v7 Level-5 .mat files (version indicator 0x0100)
 *   - Both uncompressed (v6) and zlib-compressed (v7) data elements
 *   - Numeric types: double, single, int8/16/32, uint8/16/32
 *
 * Does NOT support:
 *   - MATLAB v7.3 HDF5-based .mat files → use parseHDF5 instead
 *   - Complex arrays, cell arrays, struct arrays (not needed for HSI raw data)
 *
 * MATLAB memory layout (column-major / Fortran order):
 *   For shape [H, W, B]: flat[h + w*H + b*H*W] = element(row=h, col=w, band=b)
 *   Band b occupies flat[b*H*W .. (b+1)*H*W - 1] but rows vary fastest within each band.
 *   This parser transposes each band to row-major on load so the output matches
 *   the format expected by the rest of the viewer pipeline.
 */

// ── MATLAB format constants ──────────────────────────────────────────────────
const MI = {
  INT8: 1, UINT8: 2, INT16: 3, UINT16: 4,
  INT32: 5, UINT32: 6, SINGLE: 7, DOUBLE: 9,
  MATRIX: 14, COMPRESSED: 15,
};

const MX = {
  DOUBLE: 6, SINGLE: 7,
  INT8: 8, UINT8: 9, INT16: 10, UINT16: 11, INT32: 12, UINT32: 13,
};

// miType → { TypedArray constructor, bytes per element }
const MI_INFO = {
  [MI.INT8]:   { A: Int8Array,    b: 1 },
  [MI.UINT8]:  { A: Uint8Array,   b: 1 },
  [MI.INT16]:  { A: Int16Array,   b: 2 },
  [MI.UINT16]: { A: Uint16Array,  b: 2 },
  [MI.INT32]:  { A: Int32Array,   b: 4 },
  [MI.UINT32]: { A: Uint32Array,  b: 4 },
  [MI.SINGLE]: { A: Float32Array, b: 4 },
  [MI.DOUBLE]: { A: Float64Array, b: 8 },
};

// mxClass → human-readable dtype label
const MX_DTYPE = {
  [MX.DOUBLE]: 'float64', [MX.SINGLE]: 'float32',
  [MX.INT8]:   'int8',    [MX.UINT8]:  'uint8',
  [MX.INT16]:  'int16',   [MX.UINT16]: 'uint16',
  [MX.INT32]:  'int32',   [MX.UINT32]: 'uint32',
};

const NUMERIC_CLASSES = new Set(Object.values(MX));

// ── Low-level helpers ────────────────────────────────────────────────────────

function pad8(n) {
  return n % 8 === 0 ? n : n + (8 - n % 8);
}

async function readFileSlice(file, start, len) {
  return file.slice(start, start + len).arrayBuffer();
}

/**
 * Decompress a zlib-deflated buffer using the browser's DecompressionStream API.
 */
async function decompressWithFormat(bytes, format) {
  const ds = new DecompressionStream(format);
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();

  writer.write(bytes);
  writer.close();

  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }

  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out.buffer;
}

async function decompressDeflate(compressedData) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error(
      'DecompressionStream not available in this browser. ' +
      'Please re-save your .mat file uncompressed: save(filename, vars, \'-v6\') in MATLAB.'
    );
  }
  const bytes = compressedData instanceof Uint8Array
    ? compressedData
    : new Uint8Array(compressedData);

  // MATLAB v7 uses zlib (0x78 header). Some writers use raw deflate — try both.
  const isZlib = bytes.length >= 2 && bytes[0] === 0x78;
  try {
    return await decompressWithFormat(bytes, isZlib ? 'deflate' : 'deflate-raw');
  } catch {
    return await decompressWithFormat(bytes, isZlib ? 'deflate-raw' : 'deflate');
  }
}

// ── Tag and subelement parsing ───────────────────────────────────────────────

/**
 * Parse an element tag at `offset` within a DataView.
 * Returns { type, byteCount, dataStart, totalSize }.
 *
 * Small data element (upper 16 bits of first word ≠ 0):
 *   4-byte tag  +  4-byte data slot  =  8 bytes total.
 * Long data element (upper 16 bits == 0):
 *   8-byte tag  +  data (padded to 8-byte boundary).
 */
function readTag(view, offset, isLE) {
  const word = view.getUint32(offset, isLE);
  const hi = word >>> 16;

  if (hi !== 0) {
    // Small data element
    const type      = isLE ? (word & 0xFFFF) : hi;
    const byteCount = isLE ? hi : (word & 0xFFFF);
    return { type, byteCount, dataStart: offset + 4, totalSize: 8 };
  }

  // Long data element
  const type      = view.getUint32(offset,     isLE);
  const byteCount = view.getUint32(offset + 4, isLE);
  return { type, byteCount, dataStart: offset + 8, totalSize: 8 + pad8(byteCount) };
}

/**
 * Read a numeric subelement from a DataView at `offset`.
 * Returns { data: number[], totalSize }.
 */
function readNumericSubelem(view, offset, isLE) {
  const tag  = readTag(view, offset, isLE);
  const info = MI_INFO[tag.type];
  if (!info) return { data: [], totalSize: tag.totalSize };

  const count = Math.floor(tag.byteCount / info.b);
  const data  = [];
  for (let i = 0; i < count; i++) {
    const pos = tag.dataStart + i * info.b;
    switch (tag.type) {
      case MI.INT8:   data.push(view.getInt8(pos));             break;
      case MI.UINT8:  data.push(view.getUint8(pos));            break;
      case MI.INT16:  data.push(view.getInt16(pos,  isLE));     break;
      case MI.UINT16: data.push(view.getUint16(pos, isLE));     break;
      case MI.INT32:  data.push(view.getInt32(pos,  isLE));     break;
      case MI.UINT32: data.push(view.getUint32(pos, isLE));     break;
      case MI.SINGLE: data.push(view.getFloat32(pos, isLE));    break;
      case MI.DOUBLE: data.push(view.getFloat64(pos, isLE));    break;
      default:        data.push(0);
    }
  }
  return { data, totalSize: tag.totalSize };
}

/**
 * Parse the header of a miMATRIX element.
 * `buf` is an ArrayBuffer containing only the matrix element content
 * (the outer 8-byte tag has already been stripped).
 *
 * Returns:
 *   { name, shape, mxClass, dtype, miDataType, dataByteOffset, dataByteCount }
 * where dataByteOffset is a byte offset relative to the start of `buf`.
 */
function parseMatrixHeader(buf, isLE) {
  const view   = new DataView(buf);
  let cursor   = 0;

  // 1. Array flags subelement (always miUINT32, 8 bytes of data → 16 bytes total)
  const flagsTag = readTag(view, cursor, isLE);
  const flags    = view.getUint32(flagsTag.dataStart, isLE);
  const mxClass  = flags & 0xFF;
  cursor += flagsTag.totalSize;

  // 2. Dimensions subelement (miINT32)
  const dimsResult = readNumericSubelem(view, cursor, isLE);
  const shape      = dimsResult.data.map(d => Math.abs(d));
  cursor += dimsResult.totalSize;

  // 3. Array name subelement (miINT8 or miUTF8)
  const nameResult = readNumericSubelem(view, cursor, isLE);
  const name       = nameResult.data.map(c => String.fromCharCode(c)).join('').replace(/\0/g, '');
  cursor += nameResult.totalSize;

  // 4. Real data subelement starts at cursor
  const dataTag = readTag(view, cursor, isLE);

  return {
    name,
    shape,
    mxClass,
    dtype:          MX_DTYPE[mxClass] || 'float64',
    miDataType:     dataTag.type,
    dataByteOffset: dataTag.dataStart,   // relative to start of buf
    dataByteCount:  dataTag.byteCount,
  };
}

// ── File scanner ─────────────────────────────────────────────────────────────

/**
 * Read the .mat file header and scan all top-level variable metadata.
 * Returns { isLE, variables: [...] }.
 *
 * Each variable entry includes everything needed to later locate and load
 * the raw data without re-scanning:
 *   { name, shape, dtype, mxClass, miDataType, fileOffset,
 *     isCompressed, isLE, dataByteOffset, dataByteCount }
 */
export async function scanMatFile(file) {
  const SCAN_BYTES = Math.min(file.size, 128 * 1024);  // 128 KB is enough for headers
  const buf  = await readFileSlice(file, 0, SCAN_BYTES);
  const view = new DataView(buf);

  // Bytes 126–127: endian indicator.
  // Per MATLAB: 'IM' (0x494D) = little-endian, 'MI' (0x4D49) = big-endian.
  const endianMark = view.getUint16(126, false);
  if (endianMark !== 0x4D49 && endianMark !== 0x494D) {
    throw new Error('Not a valid .mat file (bad endian marker at byte 126).');
  }

  // Prefer version-field endianness — some files have a mismatched endian indicator.
  // Version should be 0x0100; whichever byte order yields that is the true endianness.
  const versionLE = view.getUint16(124, true);
  const versionBE = view.getUint16(124, false);
  let isLE, version;
  if (versionLE === 0x0100) {
    isLE = true;
    version = versionLE;
  } else if (versionBE === 0x0100) {
    isLE = false;
    version = versionBE;
  } else {
    // Fall back to endian marker ('IM' = LE, 'MI' = BE)
    isLE = endianMark === 0x494D;
    version = view.getUint16(124, isLE);
  }

  if (version === 0x0200) {
    throw new Error(
      'MATLAB v7.3 HDF5-based .mat files are not supported here. ' +
      'Use the HDF5 viewer, or re-save with save(file, \'-v7\') in MATLAB.'
    );
  }
  if (version !== 0x0100) {
    throw new Error(`Unrecognised .mat version: 0x${version.toString(16)}.`);
  }

  const variables = [];
  let cursor = 128;

  while (cursor < SCAN_BYTES - 8) {
    let tag;
    try { tag = readTag(view, cursor, isLE); } catch { break; }

    if (tag.type === MI.COMPRESSED) {
      try {
        let compBytes;
        if (tag.dataStart + tag.byteCount <= SCAN_BYTES) {
          compBytes = new Uint8Array(buf, tag.dataStart, tag.byteCount);
        } else {
          const fullBuf = await readFileSlice(file, tag.dataStart, tag.byteCount);
          compBytes = new Uint8Array(fullBuf);
        }
        const decompBuf  = await decompressDeflate(compBytes);
        const innerView  = new DataView(decompBuf);
        const innerTag   = readTag(innerView, 0, isLE);

        if (innerTag.type === MI.MATRIX) {
          const matBuf = decompBuf.slice(innerTag.dataStart, innerTag.dataStart + innerTag.byteCount);
          const info   = parseMatrixHeader(matBuf, isLE);
          if (NUMERIC_CLASSES.has(info.mxClass) && info.shape.length >= 2) {
            variables.push({ ...info, fileOffset: cursor, isCompressed: true, isLE });
          }
        }
      } catch (e) {
        console.warn(`Could not inspect compressed element at byte ${cursor}:`, e.message);
      }

    } else if (tag.type === MI.MATRIX) {
      try {
        const available = Math.min(tag.byteCount, SCAN_BYTES - tag.dataStart);
        const matBuf    = buf.slice(tag.dataStart, tag.dataStart + available);
        const info      = parseMatrixHeader(matBuf, isLE);
        if (NUMERIC_CLASSES.has(info.mxClass) && info.shape.length >= 2) {
          variables.push({ ...info, fileOffset: cursor, isCompressed: false, isLE });
        }
      } catch (e) {
        console.warn(`Could not parse matrix element at byte ${cursor}:`, e.message);
      }
    }

    // MATLAB Level-5 writers commonly omit 8-byte padding after an
    // miCOMPRESSED top-level element (the uncompressed elements are padded).
    // Using readTag().totalSize here skips bytes from the next variable and can
    // make a valid 3D cube disappear from the structure tree.
    cursor += tag.type === MI.COMPRESSED
      ? 8 + tag.byteCount
      : tag.totalSize;
    if (cursor >= file.size) break;
  }

  const sourceIsZyx = /(?:^|_)zyx(?:_|\.|$)/i.test(file.name);
  for (const variable of variables) {
    variable.transposeSpatial =
      sourceIsZyx &&
      variable.shape.length === 3 &&
      detectMatLayout(variable.shape).bandsIndex === 0;
  }

  return { isLE, variables };
}

// ── Raw data loader ──────────────────────────────────────────────────────────

/**
 * Load the flat raw TypedArray for a scanned variable.
 * For uncompressed files this performs a direct byte-range read (fast, O(1) seeks).
 * For compressed files the element is fully decompressed first.
 */
async function loadRawData(file, varInfo) {
  const { fileOffset, isCompressed, isLE, miDataType, dataByteCount } = varInfo;
  const typeInfo = MI_INFO[miDataType];
  if (!typeInfo) throw new Error(`Unsupported MATLAB data type code: ${miDataType}`);

  let dataBuf;

  if (isCompressed) {
    // Read the outer compressed element tag (8 bytes) then decompress
    const outerTagBuf = await readFileSlice(file, fileOffset, 8);
    const outerTag    = readTag(new DataView(outerTagBuf), 0, isLE);
    const compBuf     = await readFileSlice(file, fileOffset + 8, outerTag.byteCount);
    const decompBuf   = await decompressDeflate(new Uint8Array(compBuf));

    const innerView = new DataView(decompBuf);
    const innerTag  = readTag(innerView, 0, isLE);
    const matBuf    = decompBuf.slice(innerTag.dataStart, innerTag.dataStart + innerTag.byteCount);
    const info      = parseMatrixHeader(matBuf, isLE);

    dataBuf = matBuf.slice(info.dataByteOffset, info.dataByteOffset + info.dataByteCount);

  } else {
    // Uncompressed: seek directly to the data bytes in the file.
    // Re-parse the matrix header from a small read to get the exact data offset.
    const HDR_PEEK = 1024;  // far more than any matrix header needs
    const hdrBuf   = await readFileSlice(file, fileOffset + 8, HDR_PEEK);
    const info     = parseMatrixHeader(hdrBuf, isLE);

    // Absolute data start in file = outer-tag-start + outer-tag-size + relative-data-offset
    const absDataOffset = fileOffset + 8 + info.dataByteOffset;
    dataBuf = await readFileSlice(file, absDataOffset, info.dataByteCount);
  }

  return new typeInfo.A(dataBuf);
}

// ── Band layout helpers ──────────────────────────────────────────────────────

/**
 * For MATLAB shape [H, W, B] stored in column-major order,
 * extract band `bIdx` (0-based) and return it as Array<TypedArray>
 * in row-major format: result[row][col].
 *
 * Column-major means: flat[h + w*H + b*H*W] = element(h, w, b)
 * Band b block spans flat[b*H*W .. (b+1)*H*W - 1] with rows varying fastest.
 */
function extractBand_HWB(flat, H, W, bIdx, TypedArrayCtor) {
  const lines      = new Array(H);
  const bandOffset = bIdx * H * W;
  for (let row = 0; row < H; row++) {
    const line = new TypedArrayCtor(W);
    for (let col = 0; col < W; col++) {
      line[col] = flat[bandOffset + row + col * H];
    }
    lines[row] = line;
  }
  return lines;
}

/**
 * For MATLAB shape [B, H, W] stored in column-major order:
 *   flat[b + h*B + w*B*H] = element(b, h, w)
 */
function extractBand_BHW(flat, H, W, B, bIdx, TypedArrayCtor) {
  const lines = new Array(H);
  for (let row = 0; row < H; row++) {
    const line = new TypedArrayCtor(W);
    for (let col = 0; col < W; col++) {
      line[col] = flat[bIdx + row * B + col * B * H];
    }
    lines[row] = line;
  }
  return lines;
}

/**
 * For MATLAB shape [H, B, W] stored in column-major order:
 *   flat[h + b*H + w*H*B] = element(h, b, w)
 */
function extractBand_HBW(flat, H, W, B, bIdx, TypedArrayCtor) {
  const lines = new Array(H);
  for (let row = 0; row < H; row++) {
    const line = new TypedArrayCtor(W);
    for (let col = 0; col < W; col++) {
      line[col] = flat[row + bIdx * H + col * H * B];
    }
    lines[row] = line;
  }
  return lines;
}

function transposeBand(lines, TypedArrayCtor) {
  const sourceHeight = lines.length;
  const sourceWidth = lines[0]?.length || 0;
  const transposed = new Array(sourceWidth);

  for (let row = 0; row < sourceWidth; row++) {
    const line = new TypedArrayCtor(sourceHeight);
    for (let col = 0; col < sourceHeight; col++) {
      line[col] = lines[col][row];
    }
    transposed[row] = line;
  }
  return transposed;
}

/**
 * Detect bands/height/width from a 3D shape.
 * Uses the same heuristic as parseNPY: smallest dimension = bands.
 * Returns { bandsIndex, H, W, B }.
 */
export function detectMatLayout(shape, bandsIndexOverride = null) {
  let bandsIndex = 0;
  let minDim = shape[0];
  if (shape[1] < minDim) { bandsIndex = 1; minDim = shape[1]; }
  if (shape[2] < minDim) { bandsIndex = 2; }

  if (Number.isInteger(bandsIndexOverride) && bandsIndexOverride >= 0 && bandsIndexOverride < shape.length) {
    bandsIndex = bandsIndexOverride;
  }

  let H, W, B;
  if      (bandsIndex === 2) { [H, W, B] = shape; }
  else if (bandsIndex === 0) { [B, H, W] = shape; }
  else                       { H = shape[0]; B = shape[1]; W = shape[2]; }

  return { bandsIndex, H, W, B };
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Parse .mat file structure (header scan only — fast even for very large files).
 * Returns a structure tree compatible with StructuredFileUpload.
 */
export async function parseMatStructure(file) {
  const t0          = performance.now();
  const fileSizeMB  = (file.size / 1024 / 1024).toFixed(1);
  console.log(`Scanning .mat structure for ${fileSizeMB} MB file…`);

  const { isLE, variables } = await scanMatFile(file);

  if (variables.length === 0) {
    throw new Error(
      'No supported numeric arrays found in .mat file. ' +
      'Ensure the file contains 2D/3D numeric data saved in MATLAB Level-5 format (-v6 or -v7).'
    );
  }

  const parsingTime = performance.now() - t0;
  const arrays3D = variables.filter(v => v.shape.length === 3);
  const wavelengthVectors = variables.filter(v => {
    const is1D = v.shape.length === 1;
    const isSingleton2D = v.shape.length === 2 && v.shape.some(dimension => dimension === 1);
    const elementCount = v.shape.reduce((total, dimension) => total * dimension, 1);
    return (is1D || isSingleton2D) && elementCount > 3;
  });

  const structure = {
    name:        file.name,
    type:        'root',
    path:        '/',
    children:    [],
    parsingTime,
    efficiency:  'Header scan — fast for any file size',
    isHeaderOnly: true,
    matMetadata: { variables, isLE },
  };

  for (const v of variables) {
    const is3D = v.shape.length === 3;
    const isSingleton2D = v.shape.length === 2 && v.shape.some(dimension => dimension === 1);
    const elementCount = v.shape.reduce((total, dimension) => total * dimension, 1);
    const isWavelengthVector =
      (v.shape.length === 1 || isSingleton2D) && elementCount > 3;
    structure.children.push({
      name:                   v.name,
      type:                   'dataset',
      path:                   `/${v.name}`,
      shape:                  v.shape,
      dtype:                  v.dtype,
      isReflectanceCandidate: is3D,
      isWavelengthCandidate:  isWavelengthVector,
      description:            `${v.shape.join(' × ')} ${v.dtype}${v.isCompressed ? ' (compressed)' : ''}`,
      matVarInfo:             v,
    });
  }

  // If there are 3D arrays but no 1D wavelength array, offer a virtual wavelength node
  if (arrays3D.length > 0 && wavelengthVectors.length === 0) {
    const hsi      = arrays3D[0];
    const numBands = Math.min(...hsi.shape);
    structure.children.push({
      name:                  'wavelengths (generated)',
      type:                  'dataset',
      path:                  '/wavelengths',
      shape:                 [numBands],
      dtype:                 'float64',
      isWavelengthCandidate: true,
      isVirtual:             true,
      description:           `${numBands} generated wavelength values`,
    });
  }

  console.log(
    `Scanned .mat file in ${parsingTime.toFixed(1)} ms — ` +
    `${variables.length} variable(s): ` +
    variables.map(v => `${v.name} [${v.shape.join(', ')}] ${v.dtype}`).join(', ')
  );
  return structure;
}

/**
 * Load selective bands from a 3D .mat variable.
 * The smallest dimension is treated as bands (same heuristic as parseNPY).
 * Returns bandData[i][line] = TypedArray of width samples.
 */
export async function loadMatSpecificBands(file, varInfo, bandNumbers) {
  const t0 = performance.now();
  const { shape, miDataType } = varInfo;
  const typeInfo = MI_INFO[miDataType];
  if (!typeInfo) throw new Error(`Unsupported MATLAB data type: ${miDataType}`);
  if (shape.length !== 3) throw new Error(`Expected 3D array, got shape [${shape.join(', ')}]`);

  const { bandsIndex, H, W, B } = detectMatLayout(shape, varInfo.bandsIndex);
  const validBands = bandNumbers.map(n => Math.max(1, Math.min(B, Math.floor(n) || 1)));

  console.log(
    `Loading ${validBands.length} band(s) from [${shape.join(', ')}] ${varInfo.dtype} ` +
    `(bandsIndex=${bandsIndex}, layout: ${['B,H,W','H,B,W','H,W,B'][bandsIndex]})`
  );

  // Load entire flat data (one file read or decompress)
  const flat = await loadRawData(file, varInfo);
  console.log(`Raw data loaded in ${(performance.now() - t0).toFixed(0)} ms — extracting bands…`);

  const bandData = new Array(validBands.length);
  for (let i = 0; i < validBands.length; i++) {
    const bIdx = validBands[i] - 1;  // convert to 0-based
    if      (bandsIndex === 2) bandData[i] = extractBand_HWB(flat, H, W,    bIdx, typeInfo.A);
    else if (bandsIndex === 0) bandData[i] = extractBand_BHW(flat, H, W, B, bIdx, typeInfo.A);
    else                       bandData[i] = extractBand_HBW(flat, H, W, B, bIdx, typeInfo.A);
    if (varInfo.transposeSpatial) {
      bandData[i] = transposeBand(bandData[i], typeInfo.A);
    }
  }

  console.log(`Band extraction done in ${(performance.now() - t0).toFixed(0)} ms`);
  return bandData;
}

/**
 * Load a .mat variable by path (variable name with leading '/').
 * Supports { selectiveBands: [1, 2, 3] } option for efficient band loading.
 */
export async function loadMatVariable(file, datasetPath, options = {}) {
  const varName = datasetPath.replace(/^\//, '');

  // Virtual wavelength generation
  if (varName === 'wavelengths' || varName.startsWith('wavelengths (')) {
    const { variables } = await scanMatFile(file);
    const hsi = variables.find(v => v.shape.length === 3);
    if (!hsi) throw new Error('Cannot generate wavelengths: no 3D array found in .mat file.');
    const numBands   = Math.min(...hsi.shape);
    const wavelengths = new Float64Array(numBands);
    // Default VNIR grid (matches common NTIRE-style cubes); better RGB than 400–2500 stretch
    for (let i = 0; i < numBands; i++) {
      wavelengths[i] = numBands === 1 ? 400 : 400 + (i * 300 / (numBands - 1));
    }
    console.warn('Using generated wavelengths (400–700 nm). For accurate analysis, store a wavelength array in the .mat file.');
    return {
      data:       wavelengths,
      shape:      [numBands],
      dtype:      'float64',
      attributes: { description: 'Generated wavelength values (nm)' },
    };
  }

  // Find variable
  const { variables } = await scanMatFile(file);
  const varInfo = variables.find(v => v.name === varName);
  if (!varInfo) throw new Error(`Variable '${varName}' not found in .mat file.`);

  if (options.selectiveBands && Array.isArray(options.selectiveBands)) {
    const bandData = await loadMatSpecificBands(file, varInfo, options.selectiveBands);
    return {
      data:       bandData,
      shape:      varInfo.shape,
      dtype:      varInfo.dtype,
      attributes: { description: `MATLAB variable '${varName}'`, bandsLoaded: options.selectiveBands },
    };
  }

  const rawData = await loadRawData(file, varInfo);
  return {
    data:       rawData,
    shape:      varInfo.shape,
    dtype:      varInfo.dtype,
    attributes: { description: `MATLAB variable '${varName}'` },
  };
}

/**
 * Extract the full spectral profile for a single pixel from a 3D .mat variable.
 * Returns an array of { band, wavelength, value } objects.
 */
export async function extractMatPixelSpectrum(file, matVarInfo, x, y, wavelengthData) {
  const { shape, miDataType } = matVarInfo;
  if (shape.length !== 3) throw new Error(`Expected 3D array, got shape [${shape.join(', ')}]`);

  const { bandsIndex, H: sourceH, W: sourceW, B } = detectMatLayout(shape, matVarInfo.bandsIndex);
  const H = matVarInfo.transposeSpatial ? sourceW : sourceH;
  const W = matVarInfo.transposeSpatial ? sourceH : sourceW;

  if (x < 0 || x >= W || y < 0 || y >= H) {
    throw new Error(`Pixel (${x}, ${y}) out of bounds (${W}×${H})`);
  }

  const flat     = await loadRawData(file, matVarInfo);
  const spectrum = [];

  for (let b = 0; b < B; b++) {
    let value;
    if (bandsIndex === 2) {
      value = flat[y + x * sourceH + b * sourceH * sourceW];
    } else if (bandsIndex === 0 && matVarInfo.transposeSpatial) {
      value = flat[b + x * B + y * B * sourceH];
    } else if (bandsIndex === 0) {
      value = flat[b + y * B + x * B * sourceH];
    } else {
      value = flat[y + b * sourceH + x * sourceH * B];
    }

    const wavelength = wavelengthData?.values?.[b] ?? (400 + b * 2100 / B);
    spectrum.push({ band: b + 1, wavelength, value });
  }

  return spectrum;
}
