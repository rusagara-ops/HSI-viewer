import { selectDefaultRGBBands } from './bandSelection.js';

function structuredDataIndex(metadata, bandAxis, band, line, sample) {
  const bands = metadata.bands;
  const lines = metadata._sourceLines || metadata.lines;
  const samples = metadata._sourceSamples || metadata.samples;

  if (bandAxis === 0) {
    // [bands, lines, samples]
    return band * lines * samples + line * samples + sample;
  }
  if (bandAxis === 1) {
    // [lines, bands, samples]
    return line * bands * samples + band * samples + sample;
  }
  // [lines, samples, bands]
  return line * samples * bands + sample * bands + band;
}

function resolveLayoutBandAxis(metadata) {
  if (Number.isInteger(metadata.bandAxis)) return metadata.bandAxis;

  const shape = metadata.originalShape;
  const { bands } = metadata;
  if (shape?.[0] === bands) return 0;
  if (shape?.[1] === bands) return 1;
  if (shape?.[2] === bands) return 2;
  return 2;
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

function fillBandArray(data, metadata, bandAxis, bandIndex, lines, samples) {
  const bandArray = new Array(lines);
  for (let line = 0; line < lines; line++) {
    bandArray[line] = new Float64Array(samples);
  }

  let validPixels = 0;
  for (let line = 0; line < lines; line++) {
    for (let sample = 0; sample < samples; sample++) {
      const index = structuredDataIndex(metadata, bandAxis, bandIndex, line, sample);
      if (index < data.length) {
        const value = data[index];
        bandArray[line][sample] = value;
        if (value > 0) validPixels++;
      }
    }
  }

  return { bandArray, validPixels, pixelsProcessed: lines * samples };
}

// Process structured data (from NetCDF or HDF5 file structure selection)
// into a format compatible with the existing pipeline
export function processStructuredData(wavelengthData, reflectanceData, metadata) {
  const bandData = [];
  const { samples, lines, bands } = metadata;

  if (metadata.originalShape.length !== 3) {
    throw new Error(`Unsupported reflectance data shape: ${metadata.originalShape}`);
  }

  const shape = metadata.originalShape;
  let data;
  if (reflectanceData.data instanceof ArrayBuffer) {
    data = new Uint16Array(reflectanceData.data);
  } else if (ArrayBuffer.isView(reflectanceData.data)) {
    data = reflectanceData.data;
  } else {
    data = Float64Array.from(reflectanceData.data || []);
  }

  const bandAxis = resolveLayoutBandAxis(metadata);

  console.log('🔍 Structured Data Layout Detection:');
  console.log('  Original shape:', shape);
  console.log('  Band axis:', bandAxis);
  console.log('  Expected dimensions - bands:', bands, 'lines:', lines, 'samples:', samples);

  const defaultBands = selectDefaultRGBBands({
    bands,
    wavelengthValues: wavelengthData.values,
  });

  for (let i = 0; i < defaultBands.length; i++) {
    const bandNumber = defaultBands[i];
    const bandIndex = bandNumber - 1;
    let { bandArray, validPixels, pixelsProcessed } = fillBandArray(
      data,
      metadata,
      bandAxis,
      bandIndex,
      lines,
      samples
    );

    if (metadata.isMat73 || metadata.transposeSpatial) {
      bandArray = transposeBand(bandArray);
    }

    console.log(`    ✅ Band ${bandNumber} loaded: ${validPixels}/${pixelsProcessed} valid pixels`);
    bandData.push(bandArray);
  }

  metadata.defaultBands = defaultBands;
  metadata.loadedBands = defaultBands;
  metadata.bandAxis = bandAxis;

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
      wavelengthSource: 'structured file selection',
    },
  };
}

export function loadStructuredBands(reflectanceData, metadata, bandNumbers) {
  const { samples, lines, bands } = metadata;
  const sourceSamples = metadata._sourceSamples || samples;
  const sourceLines = metadata._sourceLines || lines;
  const data = ArrayBuffer.isView(reflectanceData.data)
    ? reflectanceData.data
    : Float64Array.from(reflectanceData.data || []);
  const bandAxis = resolveLayoutBandAxis({ ...metadata, bands });

  const bandData = [];
  for (let i = 0; i < bandNumbers.length; i++) {
    const bandIndex = bandNumbers[i] - 1;
    let { bandArray } = fillBandArray(
      data,
      metadata,
      bandAxis,
      bandIndex,
      sourceLines,
      sourceSamples
    );

    if (metadata.isMat73 || metadata.transposeSpatial) {
      bandArray = transposeBand(bandArray);
    }
    bandData.push(bandArray);
  }

  return bandData;
}

export function extractStructuredPixelSpectrum(reflectanceData, metadata, wavelengthData, x, y) {
  const { samples, lines, bands } = metadata;
  const data = ArrayBuffer.isView(reflectanceData.data)
    ? reflectanceData.data
    : Float64Array.from(reflectanceData.data || []);

  if (x < 0 || x >= samples || y < 0 || y >= lines) {
    throw new Error(`Pixel coordinates (${x}, ${y}) out of bounds`);
  }

  const bandAxis = resolveLayoutBandAxis(metadata);
  const transposeSpatial = metadata.isMat73 || metadata.transposeSpatial;
  const sourceX = transposeSpatial ? y : x;
  const sourceY = transposeSpatial ? x : y;
  const spectrum = [];

  for (let band = 0; band < bands; band++) {
    const index = structuredDataIndex(metadata, bandAxis, band, sourceY, sourceX);
    spectrum.push({
      band: band + 1,
      wavelength: wavelengthData.values ? wavelengthData.values[band] : band + 1,
      value: data[index],
    });
  }

  return spectrum;
}
