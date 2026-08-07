import { selectDefaultRGBBands } from './bandSelection.js';
import { formatMetadataSummary, getCompactSummary } from './consoleInfo.js';
import { isValidPixelValue } from './dataValidation.js';

// Enhanced parseHDRFile function with better field extraction
export async function parseHDRFile(hdrFile) {
  const text = await hdrFile.text();
  const metadata = {};

  // First pass: extract simple key-value pairs
  let currentKey = null;
  let currentValue = '';
  let inMultilineValue = false;

  text.split('\n').forEach((line) => {
    const trimmedLine = line.trim();

    if (trimmedLine.includes('=') && !inMultilineValue) {
      const [key, value] = trimmedLine.split('=');
      currentKey = key.trim();
      currentValue = value.trim();

      if (currentValue.includes('{') && !currentValue.includes('}')) {
        inMultilineValue = true;
      } else {
        metadata[currentKey] = currentValue;
        currentKey = null;
        currentValue = '';
      }
    } else if (inMultilineValue && currentKey) {
      currentValue += ' ' + trimmedLine;
      if (trimmedLine.includes('}')) {
        metadata[currentKey] = currentValue;
        inMultilineValue = false;
        currentKey = null;
        currentValue = '';
      }
    }
  });

  // Parse wavelength data
  if (metadata.wavelength) {
    try {
      const wavelengthStr = metadata.wavelength.replace(/[{}]/g, '');
      const parsedWavelengths = wavelengthStr.split(',')
        .map(w => parseFloat(w.trim()))
        .filter(w => !isNaN(w));

      const expectedBands = parseInt(metadata.bands, 10);
      if (parsedWavelengths.length === expectedBands) {
        metadata.wavelengthValues = parsedWavelengths;
      } else {
        metadata.wavelengthValues = [];
      }
    } catch (error) {
      console.error('Error parsing wavelength data:', error);
      metadata.wavelengthValues = [];
    }
  }

  // Parse FWHM data
  if (metadata.fwhm) {
    try {
      const fwhmStr = metadata.fwhm.replace(/[{}]/g, '');
      const parsedFwhm = fwhmStr.split(',')
        .map(f => parseFloat(f.trim()))
        .filter(f => !isNaN(f));
      metadata.fwhmValues = parsedFwhm;
    } catch (error) {
      console.error('Error parsing FWHM data:', error);
      metadata.fwhmValues = [];
    }
  }

  // Parse default bands
  if (metadata["default bands"]) {
    try {
      const bandsStr = metadata["default bands"].replace(/[{}]/g, '');
      const parsedBands = bandsStr.split(',')
        .map(b => parseInt(b.trim(), 10))
        .filter(b => !isNaN(b));
      metadata.parsedDefaultBands = parsedBands;
    } catch (error) {
      console.error('Error parsing default bands:', error);
    }
  }

  // Parse map info for geographic data
  if (metadata["map info"]) {
    try {
      const mapStr = metadata["map info"].replace(/[{}]/g, '');
      const mapParts = mapStr.split(',').map(s => s.trim());
      if (mapParts.length >= 7) {
        metadata.mapInfo = {
          projection: mapParts[0],
          referencePixelX: parseFloat(mapParts[1]),
          referencePixelY: parseFloat(mapParts[2]),
          referenceCoordX: parseFloat(mapParts[3]),
          referenceCoordY: parseFloat(mapParts[4]),
          pixelSizeX: parseFloat(mapParts[5]),
          pixelSizeY: parseFloat(mapParts[6]),
          zone: mapParts[7] || null,
          hemisphere: mapParts[8] || null,
          datum: mapParts[9] || null,
          units: mapParts[10] || null
        };
      }
    } catch (error) {
      console.error('Error parsing map info:', error);
    }
  }

  const interleave = metadata.interleave ? metadata.interleave.toLowerCase() : 'bsq';
  
  // Use parsed default bands if available, otherwise use intelligent selection
  const defaultBands = metadata.parsedDefaultBands || selectDefaultRGBBands({
    bands: metadata.bands,
    wavelengthValues: metadata.wavelengthValues
  });
  
  const byteOrder = parseInt(metadata["byte order"], 10);
  const isBigEndian = byteOrder === 1;

  // Parse numeric values with enhanced error checking
  const finalMetadata = {
    ...metadata,
    samples: parseInt(metadata.samples, 10),
    lines: parseInt(metadata.lines, 10),
    bands: parseInt(metadata.bands, 10),
    dataType: parseInt(metadata["data type"], 10),
    interleave: interleave,
    byteOrder: isNaN(byteOrder) ? 0 : byteOrder,
    isBigEndian: isBigEndian,
    defaultBands: defaultBands,
    
    // Enhanced fields
    dataIgnoreValue: parseFloat(metadata["data ignore value"]) || null,
    reflectanceScaleFactor: parseFloat(metadata["reflectance scale factor"]) || null,
    headerOffset: parseInt(metadata["header offset"], 10) || 0,
    
    // Geographic info
    pixelSizeMeters: metadata.mapInfo?.pixelSizeX || null,
    coordinateSystem: metadata.mapInfo?.projection || null
  };

  console.log(formatMetadataSummary(finalMetadata));
  return finalMetadata;
}

// Helper function to read specific bytes from a file
async function readFileBytes(file, start, length) {
  const slice = file.slice(start, start + length);
  return await slice.arrayBuffer();
}

// ENVI data type → bytes per sample
// 1=byte, 2=int16, 3=int32, 4=float32, 5=float64, 12=uint16, 13=uint32, 14=int64, 15=uint64
export function getEnviBytesPerSample(dataType) {
  const bytesMap = {
    1: 1,
    2: 2,
    3: 4,
    4: 4,
    5: 8,
    12: 2,
    13: 4,
    14: 8,
    15: 8
  };
  return bytesMap[dataType] || 2;
}

function getEnviTypedArrayConstructor(dataType) {
  switch (dataType) {
    case 1: return Uint8Array;
    case 2: return Int16Array;
    case 3: return Int32Array;
    case 4: return Float32Array;
    case 5: return Float64Array;
    case 12: return Uint16Array;
    case 13: return Uint32Array;
    case 14: return BigInt64Array;
    case 15: return BigUint64Array;
    default:
      console.warn(`Unsupported ENVI data type: ${dataType}, defaulting to Uint16Array`);
      return Uint16Array;
  }
}

function swapEndianInPlace(u8, bytesPerSample) {
  if (bytesPerSample <= 1) return;
  for (let i = 0; i < u8.length; i += bytesPerSample) {
    let left = i;
    let right = i + bytesPerSample - 1;
    while (left < right) {
      const tmp = u8[left];
      u8[left] = u8[right];
      u8[right] = tmp;
      left += 1;
      right -= 1;
    }
  }
}

// Helper function to handle endianness when creating typed arrays
function createEndianAwareTypedArray(buffer, isBigEndian, dataType = 12) {
  const TypedArray = getEnviTypedArrayConstructor(dataType);
  const bytesPerSample = getEnviBytesPerSample(dataType);

  if (isBigEndian && bytesPerSample > 1) {
    const swappedBuffer = buffer.slice(0);
    swapEndianInPlace(new Uint8Array(swappedBuffer), bytesPerSample);
    return new TypedArray(swappedBuffer);
  }

  return new TypedArray(buffer);
}

// Calculate byte offset for a specific band/line/sample
function calculateOffset(band, line, sample, metadata) {
  const { samples, lines, bands, interleave, dataType } = metadata;
  const bandIndex = band - 1; // Convert to 0-based indexing
  const totalPixels = samples * lines;
  const bytesPerSample = getEnviBytesPerSample(dataType);
  const headerOffset = metadata.headerOffset || 0;

  let elementOffset;
  switch (interleave.toLowerCase()) {
    case 'bil': // Band Interleaved by Line
      elementOffset = (line * samples * bands) + (bandIndex * samples) + sample;
      break;
    case 'bip': // Band Interleaved by Pixel
      elementOffset = (line * samples * bands) + (sample * bands) + bandIndex;
      break;
    case 'bsq': // Band Sequential (default)
    default:
      elementOffset = (bandIndex * totalPixels) + (line * samples) + sample;
      break;
  }
  return headerOffset + elementOffset * bytesPerSample;
}

// Load only specific bands from the hyperspectral data file using streaming reads
export async function parseSpecificBands(dataFile, metadata, bandNumbers) {
  const { samples, lines, bands, interleave, isBigEndian, dataType } = metadata;
  const bytesPerSample = getEnviBytesPerSample(dataType);
  const headerOffset = metadata.headerOffset || 0;
  const TypedArray = getEnviTypedArrayConstructor(dataType);

  // Validate band numbers
  const validBandNumbers = bandNumbers.map(band =>
    Math.max(1, Math.min(bands, Math.floor(band) || 1))
  );

  // Array of arrays for the requested bands
  const bandData = new Array(validBandNumbers.length);

  // For BSQ format, we can read entire bands efficiently
if (interleave.toLowerCase() === 'bsq') {
  const totalPixels = samples * lines;
  const bandSizeBytes = totalPixels * bytesPerSample;
  
  // Pre-allocate all band arrays
  for (let i = 0; i < validBandNumbers.length; i++) {
    bandData[i] = new Array(lines);
  }

  // Read all bands in parallel for maximum speed
  const readPromises = validBandNumbers.map(async (bandNumber, i) => {
    const bandIndex = bandNumber - 1;
    const bandStartByte = headerOffset + bandIndex * bandSizeBytes;

    try {
      // Read entire band in one operation
      const bandBuffer = await readFileBytes(dataFile, bandStartByte, bandSizeBytes);
      const rawBandData = createEndianAwareTypedArray(bandBuffer, isBigEndian, dataType);

      // Fast line assignment using subarray views (zero-copy)
      for (let line = 0; line < lines; line++) {
        const lineStart = line * samples;
        bandData[i][line] = rawBandData.subarray(lineStart, lineStart + samples);
      }
    } catch (error) {
      console.error(`Error reading band ${bandNumber}:`, error);
      throw error;
    }
  });

  // Wait for all bands to finish reading in parallel
  await Promise.all(readPromises);
}
  // For BIL format, read by lines
  else if (interleave.toLowerCase() === 'bil') {
    // Initialize all band arrays
    for (let i = 0; i < validBandNumbers.length; i++) {
      bandData[i] = new Array(lines);
    }

    // Read data line by line
    for (let line = 0; line < lines; line++) {
      for (let i = 0; i < validBandNumbers.length; i++) {
        const bandNumber = validBandNumbers[i];
        const bandIndex = bandNumber - 1;

        // Calculate position for this band in this line
        const lineStartByte = headerOffset + line * samples * bands * bytesPerSample;
        const bandStartByte = lineStartByte + (bandIndex * samples * bytesPerSample);
        const bandLineSizeBytes = samples * bytesPerSample;

        // Read this band's data for this line
        const lineBuffer = await readFileBytes(dataFile, bandStartByte, bandLineSizeBytes);
        const rawLineData = createEndianAwareTypedArray(lineBuffer, isBigEndian, dataType);

        bandData[i][line] = rawLineData;
      }
    }
  }

  // Line-by-line BIP processing as suggested by advisor

else {
  // BIP format - Band Interleaved by Pixel (LINE-BY-LINE)
  console.log(`🚀 BIP line-by-line processing: ${samples}×${lines}, ${bands} bands → extracting ${validBandNumbers.length} bands`);
  
  const startTime = performance.now();
  const bandsPerPixel = bands;
  const pixelsPerLine = samples;
  const bytesPerLine = pixelsPerLine * bandsPerPixel * bytesPerSample;
  
  // Pre-allocate all band arrays
  for (let i = 0; i < validBandNumbers.length; i++) {
    bandData[i] = new Array(lines);
    for (let line = 0; line < lines; line++) {
      bandData[i][line] = new TypedArray(samples);
    }
  }

  const bandIndices = validBandNumbers.map(b => b - 1);
  let pixelsProcessed = 0;

  // Process one line at a time
  for (let line = 0; line < lines; line++) {
    // Read entire line's data in one operation
    const lineStartByte = headerOffset + line * bytesPerLine;
    const lineBuffer = await readFileBytes(dataFile, lineStartByte, bytesPerLine);
    const rawLineData = createEndianAwareTypedArray(lineBuffer, isBigEndian, dataType);
    
    // Extract only the relevant bands from this line
    for (let sample = 0; sample < pixelsPerLine; sample++) {
      const pixelBaseIndex = sample * bandsPerPixel;
      
      // Extract only the requested bands for this pixel
      for (let i = 0; i < validBandNumbers.length; i++) {
        const bandIndex = bandIndices[i];
        bandData[i][line][sample] = rawLineData[pixelBaseIndex + bandIndex];
      }
    }
    
    pixelsProcessed += pixelsPerLine;
    
    // Yield to browser every 100 lines to prevent blocking
    if (line % 100 === 0 && line > 0) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    
    // Progress reporting every 500 lines
    if ((line + 1) % 500 === 0 || line === lines - 1) {
      const percentComplete = Math.round(((line + 1) / lines) * 100);
      const elapsed = (performance.now() - startTime) / 1000;
      const pixelsPerSecond = Math.round(pixelsProcessed / elapsed);
      const eta = elapsed * (lines / (line + 1)) - elapsed;
      
      console.log(`${percentComplete}% | ${pixelsPerSecond.toLocaleString()} px/s | ETA: ${eta.toFixed(1)}s`);
    }
  }
  
  const totalTime = (performance.now() - startTime) / 1000;
  const finalRate = Math.round(pixelsProcessed / totalTime);
  console.log(`✅ BIP line-by-line complete: ${totalTime.toFixed(2)}s | ${finalRate.toLocaleString()} px/s`);
}

  return bandData;
}



// Extract spectral profile for a single pixel using targeted read
export async function extractPixelSpectrum(dataFile, metadata, x, y) {
  const { samples, lines, bands, interleave, isBigEndian, dataType } = metadata;
  const bytesPerSample = getEnviBytesPerSample(dataType);
  const headerOffset = metadata.headerOffset || 0;

  // Bounds check
  if (x < 0 || x >= samples || y < 0 || y >= lines) {
    throw new Error(`Pixel coordinates (${x}, ${y}) out of bounds`);
  }

  const spectrum = [];
  const wavelengthData = metadata.wavelengthValues || [];

  // For BIP format, all bands for the pixel are contiguous
  if (interleave.toLowerCase() === 'bip') {
    const pixelStartByte = headerOffset + (y * samples * bands + x * bands) * bytesPerSample;
    const pixelSizeBytes = bands * bytesPerSample;

    const pixelBuffer = await readFileBytes(dataFile, pixelStartByte, pixelSizeBytes);
const rawPixelData = createEndianAwareTypedArray(pixelBuffer, isBigEndian, dataType);

    for (let band = 0; band < bands; band++) {
      let value = Number(rawPixelData[band]);

      if (!isValidPixelValue(value, metadata)) {
        value = 0;
      }

      const wavelength = wavelengthData[band] || band + 1;

      spectrum.push({
        band: band + 1,
        wavelength,
        value
      });
    }
  }
  // For BSQ and BIL, we need to read each band separately
  else {
    const totalPixels = samples * lines;

    for (let band = 1; band <= bands; band++) {
      let offset;

      if (interleave.toLowerCase() === 'bsq') {
        offset = headerOffset + ((band - 1) * totalPixels + y * samples + x) * bytesPerSample;
      } else { // BIL
        offset = headerOffset + (y * samples * bands + (band - 1) * samples + x) * bytesPerSample;
      }

      const valueBuffer = await readFileBytes(dataFile, offset, bytesPerSample);
      const rawValue = createEndianAwareTypedArray(valueBuffer, isBigEndian, dataType);
      let value = Number(rawValue[0]);

      if (!isValidPixelValue(value, metadata)) {
        value = 0;
      }

      const wavelength = wavelengthData[band - 1] || band;

      spectrum.push({
        band,
        wavelength,
        value
      });
    }
  }

  return spectrum;
}

/**
 * Average spectrum over a rectangular region.
 * Reads each band in contiguous line chunks (much faster than per-pixel seeks).
 */
export async function extractRegionAverageSpectrum(dataFile, metadata, x1, y1, x2, y2) {
  const { samples, lines, bands, interleave, isBigEndian, dataType } = metadata;
  const bytesPerSample = getEnviBytesPerSample(dataType);
  const headerOffset = metadata.headerOffset || 0;
  const wavelengthData = metadata.wavelengthValues || [];

  const left = Math.max(0, Math.min(x1, x2));
  const right = Math.min(samples - 1, Math.max(x1, x2));
  const top = Math.max(0, Math.min(y1, y2));
  const bottom = Math.min(lines - 1, Math.max(y1, y2));
  const regionWidth = right - left + 1;
  const regionHeight = bottom - top + 1;
  if (regionWidth <= 0 || regionHeight <= 0) {
    throw new Error('Empty rectangle region');
  }

  const totalPixels = regionWidth * regionHeight;
  // Cap samples for very large regions while keeping spatial coverage.
  const maxSamples = 2500;
  const stride = Math.max(1, Math.ceil(Math.sqrt(totalPixels / maxSamples)));
  const interleaveLower = (interleave || 'bsq').toLowerCase();
  const spectrum = [];

  if (interleaveLower === 'bip') {
    const sums = new Float64Array(bands);
    let count = 0;
    for (let y = top; y <= bottom; y += stride) {
      for (let x = left; x <= right; x += stride) {
        const pixelStart =
          headerOffset + (y * samples * bands + x * bands) * bytesPerSample;
        const buffer = await readFileBytes(dataFile, pixelStart, bands * bytesPerSample);
        const values = createEndianAwareTypedArray(buffer, isBigEndian, dataType);
        for (let band = 0; band < bands; band++) {
          const value = Number(values[band]);
          if (Number.isFinite(value)) sums[band] += value;
        }
        count += 1;
      }
    }
    for (let band = 0; band < bands; band++) {
      spectrum.push({
        band: band + 1,
        wavelength: wavelengthData[band] || band + 1,
        value: count > 0 ? sums[band] / count : 0,
      });
    }
    return spectrum;
  }

  for (let band = 0; band < bands; band++) {
    let sum = 0;
    let count = 0;

    if (interleaveLower === 'bsq') {
      const bandOffset = headerOffset + band * samples * lines * bytesPerSample;
      for (let y = top; y <= bottom; y += stride) {
        const rowStart = bandOffset + (y * samples + left) * bytesPerSample;
        const rowBytes = regionWidth * bytesPerSample;
        const buffer = await readFileBytes(dataFile, rowStart, rowBytes);
        const values = createEndianAwareTypedArray(buffer, isBigEndian, dataType);
        for (let i = 0; i < regionWidth; i += stride) {
          const value = Number(values[i]);
          if (Number.isFinite(value)) {
            sum += value;
            count += 1;
          }
        }
      }
    } else {
      // BIL
      for (let y = top; y <= bottom; y += stride) {
        const rowBandStart =
          headerOffset + (y * samples * bands + band * samples + left) * bytesPerSample;
        const rowBytes = regionWidth * bytesPerSample;
        const buffer = await readFileBytes(dataFile, rowBandStart, rowBytes);
        const values = createEndianAwareTypedArray(buffer, isBigEndian, dataType);
        for (let i = 0; i < regionWidth; i += stride) {
          const value = Number(values[i]);
          if (Number.isFinite(value)) {
            sum += value;
            count += 1;
          }
        }
      }
    }

    spectrum.push({
      band: band + 1,
      wavelength: wavelengthData[band] || band + 1,
      value: count > 0 ? sum / count : 0,
    });
  }

  return spectrum;
}