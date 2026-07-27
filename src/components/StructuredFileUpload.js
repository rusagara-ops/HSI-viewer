import React, { useState } from 'react';
import { parseHDF5Structure, loadHDF5Dataset } from '../utils/parseHDF5Structure.js';
import { parseHDF5StructureFromHeader, loadHDF5DatasetOnDemand, parseHDF5Bands, extractHDF5PixelSpectrum } from '../utils/hdf5HeaderParser.js';
import { parseNpyStructure, loadNpyVariable } from '../utils/parseNPY.js';
import { parseMatStructure, loadMatVariable } from '../utils/parseMAT.js';
import { processStructuredData } from '../utils/processStructuredData.js';
import { selectDefaultRGBBands } from '../utils/bandSelection.js';
import {
  resolveBandAxis,
  resolveBandAxisChoice,
  bandAxisOptionLabel,
  deriveSpatialDimensions,
  findDatasetNode,
} from '../utils/bandAxis.js';
import FileStructureTree from './FileStructureTree.js';

async function fileContainsHdf5Magic(file) {
  // MATLAB v7.3 normally places the HDF5 superblock after a user block,
  // commonly at byte 512 rather than at byte 0.
  const probeSize = Math.min(file.size, 64 * 1024);
  const head = new Uint8Array(await file.slice(0, probeSize).arrayBuffer());
  const signature = [0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a];
  const offsets = [0, 512, 1024, 2048, 4096, 8192, 16384, 32768];

  return offsets.some(offset =>
    offset + signature.length <= head.length &&
    signature.every((byte, index) => head[offset + index] === byte)
  );
}

const MAT_DTYPE_TO_ENVI = {
  uint8: 1, int16: 2, int32: 3, float32: 4, float64: 5,
  uint16: 12, uint32: 13,
};

function normalizeWavelengthValues(values, expectedCount) {
  const numeric = Array.from(values || [], Number);
  const finite = numeric.filter(Number.isFinite);
  const min = finite.length ? Math.min(...finite) : NaN;
  const max = finite.length ? Math.max(...finite) : NaN;
  const hasUsefulRange =
    numeric.length === expectedCount &&
    finite.length === numeric.length &&
    max - min > 1;

  if (hasUsefulRange) return numeric;

  console.warn('Invalid or missing wavelengths; generating a 400–700 nm grid.');
  return Array.from(
    { length: expectedCount },
    (_, index) => expectedCount === 1 ? 400 : 400 + index * 300 / (expectedCount - 1)
  );
}

const StructuredFileUpload = ({ onFileProcessed, initialFile = null, onCancel = null }) => {
  const [fileStructure, setFileStructure] = useState(null);
  const [selectedFile, setSelectedFile] = useState(null);
  const [selectedWavelength, setSelectedWavelength] = useState(null);
  const [selectedReflectance, setSelectedReflectance] = useState(null);
  const [selectedBandAxis, setSelectedBandAxis] = useState('auto');
  const [isProcessing, setIsProcessing] = useState(false);
  const [error, setError] = useState(null);
  const [useSelectiveReading] = useState(true);
  const [useHeaderOnly] = useState(true);

  // Handle initial file if provided
  React.useEffect(() => {
    if (initialFile && !selectedFile) {
      handleFileSelect(initialFile);
    }
  }, [initialFile]);

  const handleFileSelect = async (file) => {
    if (!file) return;

    setSelectedFile(file);
    setFileStructure(null);
    setSelectedWavelength(null);
    setSelectedReflectance(null);
    setSelectedBandAxis('auto');
    setError(null);
    setIsProcessing(true);

    // Check for large files and warn user
    const fileSizeMB = file.size / 1024 / 1024;
    const fileSizeGB = file.size / 1024 / 1024 / 1024;
    
    if (fileSizeMB > 500) {
      console.warn(`Large file detected: ${fileSizeMB.toFixed(1)}MB`);
    }
    
    // For very large files (>2GB), show warning but still attempt processing
    if (fileSizeGB > 2) {
      console.warn(`Very large file detected: ${fileSizeGB.toFixed(1)}GB - this may fail due to browser memory limits`);
    }

    try {
      let structure;
      const fileName = file.name.toLowerCase();

      if (fileName.endsWith('.h5') || fileName.endsWith('.hdf5') || fileName.endsWith('.nc') || fileName.endsWith('.npy') || fileName.endsWith('.mat')) {
        console.log('Processing structured file:', fileName);

        if (fileName.endsWith('.npy')) {
          console.log('Processing NumPy file');
          structure = await parseNpyStructure(file);
        } else if (fileName.endsWith('.mat')) {
          // v7.3 .mat is HDF5 under the hood — route there instead of Level-5 parser
          if (await fileContainsHdf5Magic(file)) {
            console.log('MATLAB v7.3 (.mat/HDF5) detected — using HDF5 parser');
            // The header-only parser expects an HDF5 signature at byte 0.
            // h5wasm's full parser handles MATLAB's user block correctly.
            structure = await parseHDF5Structure(file);
            structure.isMat73 = true;
          } else {
            console.log('Processing MATLAB Level-5 .mat file');
            structure = await parseMatStructure(file);
          }
        } else if (useHeaderOnly) {
          console.log('Using header-only parsing (instant for any file size)');
          structure = await parseHDF5StructureFromHeader(file);
        } else {
          structure = await parseHDF5Structure(file);
        }
      } else {
        throw new Error('Unsupported file format. Please select a HDF5 (.h5), NumPy (.npy), or MATLAB (.mat) file.');
      }

      setFileStructure(structure);
      
      // Log performance metrics
      if (structure.isHeaderOnly && structure.parsingTime) {
        console.log(`Header-only parsing took ${structure.parsingTime.toFixed(2)}ms - ${structure.efficiency} - truly instant!`);
      } else if (structure.parsingTime) {
        console.log(`Full file parsing took ${structure.parsingTime.toFixed(2)}ms - ${structure.efficiency}`);
      }
      
      // Auto-select obvious candidates
      autoSelectCandidates(structure);
      
    } catch (err) {
      setError(err.message);
    } finally {
      setIsProcessing(false);
    }
  };


  const autoSelectCandidates = (structure) => {
    const candidates = findCandidates(structure);
    
    // Auto-select if we have clear candidates
    if (candidates.wavelength.length === 1) {
      setSelectedWavelength(candidates.wavelength[0].path);
    }
    if (candidates.reflectance.length === 1) {
      setSelectedReflectance(candidates.reflectance[0].path);
    }
  };

  const findCandidates = (node, wavelengthCandidates = [], reflectanceCandidates = []) => {
    if (node.isWavelengthCandidate) {
      wavelengthCandidates.push(node);
    }
    if (node.isReflectanceCandidate) {
      reflectanceCandidates.push(node);
    }
    
    if (node.children) {
      node.children.forEach(child => 
        findCandidates(child, wavelengthCandidates, reflectanceCandidates)
      );
    }
    
    return { wavelength: wavelengthCandidates, reflectance: reflectanceCandidates };
  };

  const handleDatasetSelect = (path, dataType) => {
    if (dataType === 'wavelength') {
      setSelectedWavelength(path === selectedWavelength ? null : path);
      setSelectedBandAxis('auto');
    } else if (dataType === 'reflectance') {
      setSelectedReflectance(path === selectedReflectance ? null : path);
      setSelectedBandAxis('auto');
    }
  };

  const handleProcessFile = async () => {
    if (!selectedFile || !selectedWavelength || !selectedReflectance) {
      setError('Please select both wavelength and reflectance datasets');
      return;
    }

    setIsProcessing(true);
    setError(null);

    try {
      const fileName = selectedFile.name.toLowerCase();
      let wavelengthData, reflectanceData;

      if (fileName.endsWith('.npy')) {
        // Load NumPy datasets
        console.log('Loading NumPy datasets');

        const wavelengthResult = await loadNpyVariable(selectedFile, selectedWavelength);
        const reflectanceResult = await loadNpyVariable(selectedFile, selectedReflectance);

        wavelengthData = {
          values: Array.from(wavelengthResult.data),
          attributes: wavelengthResult.attributes
        };

        reflectanceData = {
          data: reflectanceResult.data,
          shape: reflectanceResult.shape,
          attributes: reflectanceResult.attributes
        };

      } else if (fileName.endsWith('.mat') && fileStructure?.isMat73) {
        // MATLAB v7.3 — load via HDF5 path
        console.log('Loading MATLAB v7.3 datasets via HDF5');
        const wavelengthResult = await loadHDF5Dataset(selectedFile, selectedWavelength, { useSelectiveReading: false });
        const reflectanceResult = await loadHDF5Dataset(selectedFile, selectedReflectance, { useSelectiveReading: false });

        wavelengthData = {
          values: Array.from(wavelengthResult.data),
          attributes: wavelengthResult.attributes
        };

        reflectanceData = {
          data: reflectanceResult.data,
          shape: reflectanceResult.shape,
          attributes: reflectanceResult.attributes
        };

      } else if (fileName.endsWith('.mat')) {
        // Level-5 .mat — column-major; extract bands with MAT-aware layout
        console.log('Loading MATLAB Level-5 .mat datasets (column-major)');

        const wavelengthResult = await loadMatVariable(selectedFile, selectedWavelength);
        wavelengthData = {
          values: Array.from(wavelengthResult.data),
          attributes: wavelengthResult.attributes,
        };

        const varName = selectedReflectance.replace(/^\//, '');
        const varInfo = fileStructure.matMetadata?.variables?.find(v => v.name === varName);
        if (!varInfo || varInfo.shape?.length !== 3) {
          throw new Error(`Reflectance variable '${varName}' not found or not 3D.`);
        }

        const wavelengthBandCount = wavelengthData.values?.length || null;
        const bandAxis = resolveBandAxisChoice(
          varInfo.shape,
          wavelengthBandCount,
          selectedBandAxis
        );
        const dims = deriveSpatialDimensions(varInfo.shape, bandAxis);
        const H = varInfo.transposeSpatial ? dims.width : dims.height;
        const W = varInfo.transposeSpatial ? dims.height : dims.width;
        const B = dims.bands;
        const defaultBands = selectDefaultRGBBands({
          bands: B,
          wavelengthValues: wavelengthData.values,
        });

        const reflectanceResult = await loadMatVariable(selectedFile, selectedReflectance, {
          selectiveBands: defaultBands,
        });

        const dataType = MAT_DTYPE_TO_ENVI[varInfo.dtype] || 12;
        const metadata = {
          samples: W,
          lines: H,
          bands: B,
          bandAxis,
          wavelengthValues: wavelengthData.values,
          dataType,
          interleave: 'bsq',
          byteOrder: 0,
          isBigEndian: false,
          headerOffset: 0,
          filename: selectedFile.name,
          isStructured: true,
          isMatFile: true,
          matMetadata: fileStructure.matMetadata,
          originalShape: varInfo.shape,
          matVarInfo: { ...varInfo, bandsIndex: bandAxis },
          defaultBands,
          loadedBands: defaultBands,
          hasRealWavelengths: true,
          wavelengthSource: 'matlab file',
        };

        onFileProcessed({
          file: selectedFile,
          metadata,
          bandData: reflectanceResult.data,
          wavelengthData,
          reflectanceData: {
            data: reflectanceResult.data,
            shape: varInfo.shape,
            attributes: reflectanceResult.attributes,
          },
          isStructured: true,
        });
        return;

      } else if (fileName.endsWith('.h5') || fileName.endsWith('.hdf5') || fileName.endsWith('.nc')) {
        // Load HDF5 datasets with H5Web or selective reading for large files
        const fileSizeGB = selectedFile.size / (1024 * 1024 * 1024);
        
        // Use persistent file handles for efficient loading
        const enableSelectiveReading = fileSizeGB > 0.1 && useSelectiveReading; // Lower threshold to 100MB
        
        console.log(`Loading HDF5 datasets from ${fileSizeGB.toFixed(1)}GB file, persistent handles: ${enableSelectiveReading}`);
        
        let wavelengthResult, reflectanceResult;
        if (enableSelectiveReading) {
          // Use new persistent file handle approach (no file reloading!)
          console.log('Using persistent file handles for HDF5 loading...');
          wavelengthResult = await loadHDF5DatasetOnDemand(selectedFile, selectedWavelength);
          reflectanceResult = await loadHDF5DatasetOnDemand(selectedFile, selectedReflectance);
        } else {
          // Fallback to old approach for smaller files
          wavelengthResult = await loadHDF5Dataset(selectedFile, selectedWavelength, { useSelectiveReading: false });
          reflectanceResult = await loadHDF5Dataset(selectedFile, selectedReflectance, { useSelectiveReading: false });
        }
        
        wavelengthData = {
          values: Array.from(wavelengthResult.data),
          attributes: wavelengthResult.attributes
        };
        
        reflectanceData = {
          data: reflectanceResult.data,
          shape: reflectanceResult.shape,
          attributes: reflectanceResult.attributes
        };
      }

      const wavelengthBandCount = wavelengthData.values?.length || null;
      const bandAxis = resolveBandAxisChoice(
        reflectanceData.shape,
        wavelengthBandCount,
        selectedBandAxis
      );
      const expectedBandCount = reflectanceData.shape[bandAxis];
      wavelengthData.values = normalizeWavelengthValues(
        wavelengthData.values,
        expectedBandCount
      );

      // Create metadata object compatible with existing pipeline
      let metadata = createMetadataFromStructuredData(
        wavelengthData,
        reflectanceData,
        selectedFile.name,
        bandAxis
      );
      
      // Add NPY-specific metadata for on-demand spectrum extraction
      if (fileName.endsWith('.npy') && fileStructure.npyMetadata) {
        metadata.npyMetadata = fileStructure.npyMetadata;
        metadata.isNpyFile = true;
      }

      // Add MAT-specific metadata for on-demand spectrum extraction
      if (fileName.endsWith('.mat') && fileStructure.matMetadata) {
        metadata.matMetadata = fileStructure.matMetadata;
        metadata.isMatFile = true;
      }
      if (fileName.endsWith('.mat') && fileStructure.isMat73) {
        metadata.isMat73 = true;
      }
      if (
        (fileName.endsWith('.h5') || fileName.endsWith('.hdf5') || fileName.endsWith('.nc')) &&
        /(?:^|_)xyz(?:_|\.|$)/i.test(fileName)
      ) {
        metadata.transposeSpatial = true;
      }

      // Process the structured data for the existing pipeline
      const processedData = processStructuredData(wavelengthData, reflectanceData, metadata);

      // Call the callback with processed data
      onFileProcessed({
        file: selectedFile,
        metadata: processedData.metadata,
        bandData: processedData.bandData,
        wavelengthData,
        reflectanceData,
        isStructured: true
      });

    } catch (err) {
      setError(err.message);
    } finally {
      setIsProcessing(false);
    }
  };

  const createMetadataFromStructuredData = (wavelengthData, reflectanceData, filename, bandAxisChoice = 'auto') => {
    const shape = reflectanceData.shape;
    if (shape.length !== 3) {
      throw new Error(`Unsupported reflectance data shape: ${shape}`);
    }

    const wavelengthBandCount = wavelengthData.values?.length || null;
    const bandAxis = resolveBandAxisChoice(shape, wavelengthBandCount, bandAxisChoice);
    const { height: lines, width: samples, bands } = deriveSpatialDimensions(shape, bandAxis);

    return {
      samples,
      lines,
      bands,
      bandAxis,
      wavelengthValues: wavelengthData.values,
      dataType: 12, // Default to uint16
      interleave: 'bsq',
      byteOrder: 0,
      isBigEndian: false,
      headerOffset: 0,
      filename,
      isStructured: true,
      originalShape: shape
    };
  };

  return (
    <div className="space-y-4">
      {/* Cancel Button */}
      {onCancel && (
        <div className="flex justify-between items-center">
          <button
            onClick={onCancel}
            className="text-blue-500 hover:text-blue-700 text-sm"
          >
            ← Back to file selection
          </button>
          {selectedFile && (
            <div className="text-sm text-gray-600">
              Processing: {selectedFile.name}
            </div>
          )}
        </div>
      )}
      
      {/* File Upload - only show if no initial file */}
      {!initialFile && (
        <div className="border-2 border-dashed border-gray-300 rounded-lg p-6">
          <input
            type="file"
            accept=".h5,.hdf5,.nc,.npy,.mat"
            onChange={(e) => handleFileSelect(e.target.files[0])}
            className="hidden"
            id="structured-file-input"
          />
          <label
            htmlFor="structured-file-input"
            className="cursor-pointer flex flex-col items-center justify-center"
          >
            <div className="text-4xl mb-2">📁</div>
            <div className="text-lg font-medium">Select structured data file</div>
            <div className="text-sm text-gray-500">
              Supported formats: .h5, .hdf5, .nc, .npy, .mat
            </div>
          </label>
        </div>
      )}

      {/* Processing Status */}
      {isProcessing && (
        <div className="text-center py-4">
          <div className="text-lg">Processing file...</div>
          <div className="text-sm text-gray-500">
            {selectedFile && selectedFile.size > 1024 * 1024 * 1024 
              ? `Analyzing large file (${(selectedFile.size / 1024 / 1024 / 1024).toFixed(1)}GB) - trying progressively larger header sizes...`
              : 'Analyzing file structure'
            }
          </div>
          {selectedFile && selectedFile.size > 1024 * 1024 * 1024 && (
            <div className="text-xs text-yellow-600 mt-2">
              Large files may cause memory issues. Consider using a smaller subset of the data.
            </div>
          )}
        </div>
      )}

      {/* Error Display */}
      {error && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-4">
          <div className="text-red-800 font-medium">Error:</div>
          <div className="text-red-700">{error}</div>
        </div>
      )}


      {/* File Structure Tree */}
      {fileStructure && (
        <FileStructureTree
          structure={fileStructure}
          onDatasetSelect={handleDatasetSelect}
          selectedWavelength={selectedWavelength}
          selectedReflectance={selectedReflectance}
        />
      )}

      {/* Selection Summary */}
      {fileStructure && (
        <div className="bg-gray-50 border rounded-lg p-4">
          <h4 className="font-medium mb-2">Selection Summary:</h4>
          <div className="space-y-1 text-sm">
            <div>
              <span className="font-medium">Wavelength data:</span>{' '}
              {selectedWavelength ? (
                <span className="text-blue-600">{selectedWavelength}</span>
              ) : (
                <span className="text-gray-500">Not selected</span>
              )}
            </div>
            <div>
              <span className="font-medium">Reflectance data:</span>{' '}
              {selectedReflectance ? (
                <span className="text-green-600">{selectedReflectance}</span>
              ) : (
                <span className="text-gray-500">Not selected</span>
              )}
            </div>
            {selectedReflectance && (() => {
              const node = findDatasetNode(fileStructure, selectedReflectance);
              if (!node?.shape || node.shape.length !== 3) return null;
              const wlNode = selectedWavelength
                ? findDatasetNode(fileStructure, selectedWavelength)
                : null;
              const wavelengthBandCount =
                wlNode?.shape?.find((dim) => dim > 1) ?? wlNode?.shape?.[0] ?? null;
              const autoAxis = resolveBandAxis(node.shape, wavelengthBandCount);
              const bandAxis = resolveBandAxisChoice(node.shape, wavelengthBandCount, selectedBandAxis);
              const dims = deriveSpatialDimensions(node.shape, bandAxis);
              return (
                <div className="pt-2 space-y-2">
                  <label className="block font-medium">
                    Spectral band dimension:
                    <select
                      value={selectedBandAxis}
                      onChange={(e) => setSelectedBandAxis(e.target.value)}
                      className="mt-1 block w-full rounded border border-gray-300 px-2 py-1 text-sm"
                      disabled={isProcessing}
                    >
                      <option value="auto">
                        Auto-detect{wavelengthBandCount != null ? ` (axis ${autoAxis})` : ''}
                      </option>
                      {node.shape.map((_, axis) => (
                        <option key={axis} value={String(axis)}>
                          {bandAxisOptionLabel(node.shape, axis, wavelengthBandCount, autoAxis)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <div className="text-xs text-gray-600">
                    Interpreted as {dims.height} rows × {dims.width} columns × {dims.bands} bands
                  </div>
                </div>
              );
            })()}
          </div>
        </div>
      )}

      {/* Process Button */}
      {fileStructure && (
        <div className="flex gap-2">
          {onCancel && (
            <button
              onClick={onCancel}
              disabled={isProcessing}
              className="py-3 px-4 rounded-lg font-medium bg-gray-500 text-white hover:bg-gray-600 disabled:bg-gray-300 disabled:text-gray-500"
            >
              Cancel
            </button>
          )}
          <button
            onClick={handleProcessFile}
            disabled={!selectedWavelength || !selectedReflectance || isProcessing}
            className={`flex-1 py-3 px-4 rounded-lg font-medium ${
              selectedWavelength && selectedReflectance && !isProcessing
                ? 'bg-blue-500 text-white hover:bg-blue-600'
                : 'bg-gray-300 text-gray-500 cursor-not-allowed'
            }`}
          >
            {isProcessing ? 'Processing...' : 'Process File'}
          </button>
        </div>
      )}
    </div>
  );
};

export default StructuredFileUpload;