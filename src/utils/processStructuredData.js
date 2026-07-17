import { selectDefaultRGBBands } from './bandSelection.js';

function structuredDataIndex(metadata, isSpectralFirst, band, line, sample) {
  const bands = metadata.bands;
  const lines = metadata._sourceLines || metadata.lines;
  const samples = metadata._sourceSamples || metadata.samples;

  if (isSpectralFirst) {
    return band * lines * samples + line * samples + sample;
  }

  return line * samples * bands + sample * bands + band;
}

function transposeBand(lines) {
  const sourceHeight = lines.length;
  const sourceWidth = lines[0]?.length || 0;
  const transposed = new Array(sourceWidth);

  for (let row = 0; row < sourceWidth; row++) {
    const line = new Float64Array(sourceHeight);
    for (let col = 0; col < sourceHeight; col++) {
      line[col] = lines[col][row];
    }
    transposed[row] = line;
  }
  return transposed;
}

// Process structured data (from NetCDF or HDF5 file structure selection)
// into a format compatible with the existing pipeline
export function processStructuredData(wavelengthData, reflectanceData, metadata) {
  // Create band data in the format expected by existing components
  const bandData = [];
  
  // Extract dimensions from metadata
  const { samples, lines, bands } = metadata;
  
  // Process reflectance data based on its shape
  if (metadata.originalShape.length === 3) {
    // Handle different data layouts
    const shape = metadata.originalShape;
    
    // Preserve native numeric values. Converting float/double reflectance to
    // Uint16 causes values above the sampled range to wrap and values in
    // [0, 1] to collapse to zero.
    let data;
    if (reflectanceData.data instanceof ArrayBuffer) {
      // Legacy fallback; current structured loaders return TypedArrays.
      data = new Uint16Array(reflectanceData.data);
    } else if (ArrayBuffer.isView(reflectanceData.data)) {
      data = reflectanceData.data;
    } else {
      data = Float64Array.from(reflectanceData.data || []);
    }
    
    console.log('🔍 NPY Data Layout Detection:');
    console.log('  Original shape:', shape);
    console.log('  Expected dimensions - bands:', bands, 'lines:', lines, 'samples:', samples);
    console.log('  Raw reflectanceData.data type:', reflectanceData.data.constructor.name);
    console.log('  Converted data type:', data.constructor.name);
    console.log('  Data length:', data.length);
    
    // Determine layout based on which dimension matches wavelength count
    let isSpectralFirst = false;
    let layoutDetectionMethod = 'unknown';
    
    // Improved automatic detection logic
    if (shape[0] === bands && shape[1] === lines && shape[2] === samples) {
      isSpectralFirst = true; // [bands, lines, samples]
      layoutDetectionMethod = 'perfect match: [bands, lines, samples]';
    } else if (shape[0] === lines && shape[1] === samples && shape[2] === bands) {
      isSpectralFirst = false; // [lines, samples, bands]
      layoutDetectionMethod = 'perfect match: [lines, samples, bands]';
    } else if (shape[0] === bands) {
      isSpectralFirst = true; // [bands, ?, ?]
      layoutDetectionMethod = 'fallback: first dimension matches bands';
    } else if (shape[2] === bands) {
      isSpectralFirst = false; // [?, ?, bands]
      layoutDetectionMethod = 'fallback: third dimension matches bands';
    } else if (shape[1] === bands) {
      // Middle dimension is bands - unusual but possible
      isSpectralFirst = false; // Treat as [lines, bands, samples] -> [lines, samples, bands]
      layoutDetectionMethod = 'fallback: middle dimension matches bands';
    } else {
      // No dimension matches exactly - use heuristics
      const totalExpected = bands * lines * samples;
      if (data.length === totalExpected) {
        // Data size matches, guess based on common patterns
        if (shape.length === 3) {
          isSpectralFirst = shape[0] > shape[2]; // Larger first dimension suggests spectral-first
          layoutDetectionMethod = 'heuristic: larger first dimension suggests spectral-first';
        }
      } else {
        console.warn('⚠️ Data size mismatch! Expected:', totalExpected, 'Got:', data.length);
        isSpectralFirst = false; // Default fallback
        layoutDetectionMethod = 'fallback: data size mismatch, using default';
      }
    }
    
    console.log('  📐 Detected layout:', isSpectralFirst ? '[bands, lines, samples]' : '[lines, samples, bands]');
    console.log('  🎯 Detection method:', layoutDetectionMethod);
    
    // Get default RGB bands for initial display
    const defaultBands = selectDefaultRGBBands({
      bands,
      wavelengthValues: wavelengthData.values
    });
    
    console.log('  🌈 RGB Band Selection:');
    console.log('    Red band:', defaultBands[0], '- wavelength:', wavelengthData.values[defaultBands[0] - 1]);
    console.log('    Green band:', defaultBands[1], '- wavelength:', wavelengthData.values[defaultBands[1] - 1]);
    console.log('    Blue band:', defaultBands[2], '- wavelength:', wavelengthData.values[defaultBands[2] - 1]);
    
    // Load the default RGB bands
    for (let i = 0; i < defaultBands.length; i++) {
      const bandNumber = defaultBands[i];
      const bandIndex = bandNumber - 1; // Convert to 0-based
      
      console.log(`  🔧 Loading band ${bandNumber} (index ${bandIndex}) from ${isSpectralFirst ? 'spectral-first' : 'interleaved'} data...`);
      
      // Initialize band data structure
      let bandArray = new Array(lines);
      for (let line = 0; line < lines; line++) {
        bandArray[line] = new Float64Array(samples);
      }
      
      // Fill band data based on layout
      let pixelsProcessed = 0;
      let validPixels = 0;
      
      if (isSpectralFirst) {
        // [bands, lines, samples] layout
        for (let line = 0; line < lines; line++) {
          for (let sample = 0; sample < samples; sample++) {
            const index = structuredDataIndex(metadata, true, bandIndex, line, sample);
            if (index < data.length) {
              bandArray[line][sample] = data[index];
              if (data[index] > 0) validPixels++;
            }
            pixelsProcessed++;
          }
        }
      } else {
        // [lines, samples, bands] layout
        for (let line = 0; line < lines; line++) {
          for (let sample = 0; sample < samples; sample++) {
            const index = structuredDataIndex(metadata, false, bandIndex, line, sample);
            if (index < data.length) {
              bandArray[line][sample] = data[index];
              if (data[index] > 0) validPixels++;
            }
            pixelsProcessed++;
          }
        }
      }

      if (metadata.isMat73 || metadata.transposeSpatial) {
        bandArray = transposeBand(bandArray);
      }
      
      console.log(`    ✅ Band ${bandNumber} loaded: ${validPixels}/${pixelsProcessed} valid pixels`);
      
      // Sample a few pixels to verify data
      const renderedLines = bandArray.length;
      const renderedSamples = bandArray[0]?.length || 0;
      if (renderedLines > 10 && renderedSamples > 10) {
        const sampleVal1 = bandArray[5][5];
        const sampleVal2 = bandArray[renderedLines - 5][renderedSamples - 5];
        console.log(`    📊 Sample values: center-ish=${sampleVal1}, corner-ish=${sampleVal2}`);
      }
      
      bandData.push(bandArray);
    }
    
    // Update metadata with default bands
    metadata.defaultBands = defaultBands;
    metadata.loadedBands = defaultBands;
    
    const transposeSpatial = metadata.isMat73 || metadata.transposeSpatial;
    return {
      bandData,
      metadata: {
        ...metadata,
        samples: transposeSpatial ? lines : samples,
        lines: transposeSpatial ? samples : lines,
        _sourceSamples: samples,
        _sourceLines: lines,
        wavelengthValues: wavelengthData.values,
        hasRealWavelengths: true,
        wavelengthSource: 'structured file selection'
      }
    };
  } else {
    throw new Error(`Unsupported reflectance data shape: ${metadata.originalShape}`);
  }
}

// Load specific bands from structured data
export function loadStructuredBands(reflectanceData, metadata, bandNumbers) {
  const { samples, lines, bands } = metadata;
  const sourceSamples = metadata._sourceSamples || samples;
  const sourceLines = metadata._sourceLines || lines;
  const shape = metadata.originalShape;
  const data = ArrayBuffer.isView(reflectanceData.data)
    ? reflectanceData.data
    : Float64Array.from(reflectanceData.data || []);
  
  // Determine layout
  let isSpectralFirst = false;
  if (shape[0] === bands) {
    isSpectralFirst = true; // [bands, lines, samples]
  } else if (shape[2] === bands) {
    isSpectralFirst = false; // [lines, samples, bands]
  }
  
  const bandData = [];
  
  // Load requested bands
  for (let i = 0; i < bandNumbers.length; i++) {
    const bandNumber = bandNumbers[i];
    const bandIndex = bandNumber - 1; // Convert to 0-based
    
    // Initialize band data structure
    let bandArray = new Array(sourceLines);
    for (let line = 0; line < sourceLines; line++) {
      bandArray[line] = new Float64Array(sourceSamples);
    }
    
    // Fill band data based on layout
    if (isSpectralFirst) {
      // [bands, lines, samples] layout
      for (let line = 0; line < sourceLines; line++) {
        for (let sample = 0; sample < sourceSamples; sample++) {
          const index = structuredDataIndex(metadata, true, bandIndex, line, sample);
          bandArray[line][sample] = data[index];
        }
      }
    } else {
      // [lines, samples, bands] layout
      for (let line = 0; line < sourceLines; line++) {
        for (let sample = 0; sample < sourceSamples; sample++) {
          const index = structuredDataIndex(metadata, false, bandIndex, line, sample);
          bandArray[line][sample] = data[index];
        }
      }
    }

    if (metadata.isMat73 || metadata.transposeSpatial) {
      bandArray = transposeBand(bandArray);
    }
    
    bandData.push(bandArray);
  }
  
  return bandData;
}

// Extract spectral profile from structured data
export function extractStructuredPixelSpectrum(reflectanceData, metadata, wavelengthData, x, y) {
  const { samples, lines, bands } = metadata;
  const shape = metadata.originalShape;
  const data = ArrayBuffer.isView(reflectanceData.data)
    ? reflectanceData.data
    : Float64Array.from(reflectanceData.data || []);
  
  // Bounds check
  if (x < 0 || x >= samples || y < 0 || y >= lines) {
    throw new Error(`Pixel coordinates (${x}, ${y}) out of bounds`);
  }
  
  // Determine layout
  let isSpectralFirst = false;
  if (shape[0] === bands) {
    isSpectralFirst = true; // [bands, lines, samples]
  } else if (shape[2] === bands) {
    isSpectralFirst = false; // [lines, samples, bands]
  }
  
  const spectrum = [];
  
  // Extract pixel spectrum
  for (let band = 0; band < bands; band++) {
    let value;
    
    const transposeSpatial = metadata.isMat73 || metadata.transposeSpatial;
    const sourceX = transposeSpatial ? y : x;
    const sourceY = transposeSpatial ? x : y;

    if (isSpectralFirst) {
      // [bands, lines, samples] layout
      const index = structuredDataIndex(metadata, true, band, sourceY, sourceX);
      value = data[index];
    } else {
      // [lines, samples, bands] layout
      const index = structuredDataIndex(metadata, false, band, sourceY, sourceX);
      value = data[index];
    }
    
    const wavelength = wavelengthData.values ? wavelengthData.values[band] : band + 1;
    
    spectrum.push({
      band: band + 1,
      wavelength,
      value
    });
  }
  
  return spectrum;
}