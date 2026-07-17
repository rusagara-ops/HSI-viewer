import React, { useState } from 'react';

const FileStructureTree = ({ structure, onDatasetSelect, selectedWavelength, selectedReflectance }) => {
  const [expandedNodes, setExpandedNodes] = useState(new Set(['root']));

  const toggleNode = (path) => {
    const newExpanded = new Set(expandedNodes);
    if (newExpanded.has(path)) {
      newExpanded.delete(path);
    } else {
      newExpanded.add(path);
    }
    setExpandedNodes(newExpanded);
  };

  const validateDimensions = (node) => {
    if (!node.shape || !Array.isArray(node.shape)) {
      return { isValid: true, warnings: [] };
    }

    const warnings = [];
    const dimensions = node.shape.length;

    // MATLAB/HDF5 commonly stores vectors as [1, N] or [N, 1].
    const isGoodForWavelength =
      dimensions === 1 ||
      (dimensions === 2 && node.shape.some(dimension => dimension === 1));
    if (!isGoodForWavelength && node.isWavelengthCandidate) {
      warnings.push({
        type: 'wavelength',
        message: `Wavelength data should be a vector, but this dataset has shape [${node.shape.join(' × ')}]`
      });
    }

    // Check if suitable for reflectance data (should be 3D)
    const isGoodForReflectance = dimensions === 3;
    if (!isGoodForReflectance && node.isReflectanceCandidate) {
      warnings.push({
        type: 'reflectance', 
        message: `Reflectance data should be 3-dimensional (width × height × bands), but this dataset has ${dimensions}D shape [${node.shape.join(' × ')}]`
      });
    }

    return {
      isValid: warnings.length === 0,
      warnings,
      isGoodForWavelength,
      isGoodForReflectance
    };
  };

  const renderNode = (node, level = 0) => {
    const isExpanded = expandedNodes.has(node.path);
    const hasChildren = node.children && node.children.length > 0;
    const isSelectable = node.type === 'dataset' || node.type === 'variable';
    const isWavelengthSelected = selectedWavelength === node.path;
    const isReflectanceSelected = selectedReflectance === node.path;
    const validation = validateDimensions(node);

    return (
      <div key={node.path} style={{ marginLeft: level * 20 }}>
        <div className="flex items-center py-1 hover:bg-gray-100 rounded">
          {/* Expand/Collapse Icon */}
          {hasChildren && (
            <button
              onClick={() => toggleNode(node.path)}
              className="w-4 h-4 flex items-center justify-center text-gray-500 hover:text-gray-700 mr-1"
            >
              {isExpanded ? '▼' : '▶'}
            </button>
          )}
          
          {/* Node Icon */}
          <span className="w-4 h-4 flex items-center justify-center mr-2">
            {getNodeIcon(node)}
          </span>
          
          {/* Node Name */}
          <span className="flex-1 text-sm">
            {node.name}
          </span>
          
          {/* Candidate Badges */}
          {node.isWavelengthCandidate && (
            <span className="px-2 py-1 bg-blue-100 text-blue-800 text-xs rounded ml-2">
              Wavelength?
            </span>
          )}
          {node.isReflectanceCandidate && (
            <span className="px-2 py-1 bg-green-100 text-green-800 text-xs rounded ml-2">
              Reflectance?
            </span>
          )}
          
          {/* Dimension Warning Icons */}
          {isSelectable && validation.warnings.length > 0 && (
            <span className="px-1 py-1 text-yellow-600 text-xs ml-1" title={validation.warnings.map(w => w.message).join('; ')}>
              ⚠️
            </span>
          )}

          {/* Selection Buttons */}
          {isSelectable && (
            <div className="flex gap-1 ml-2">
              <button
                onClick={() => validation.isGoodForWavelength && onDatasetSelect(node.path, 'wavelength')}
                disabled={!validation.isGoodForWavelength}
                className={`px-2 py-1 text-xs rounded ${
                  isWavelengthSelected 
                    ? 'bg-blue-500 text-white' 
                    : validation.isGoodForWavelength
                      ? 'bg-blue-100 text-blue-800 hover:bg-blue-200'
                      : 'bg-gray-200 text-gray-500 cursor-not-allowed'
                }`}
                title={validation.isGoodForWavelength ? "Select as wavelength data" : "Invalid for wavelength data - must be a vector"}
              >
                λ
              </button>
              <button
                onClick={() => validation.isGoodForReflectance && onDatasetSelect(node.path, 'reflectance')}
                disabled={!validation.isGoodForReflectance}
                className={`px-2 py-1 text-xs rounded ${
                  isReflectanceSelected 
                    ? 'bg-green-500 text-white' 
                    : validation.isGoodForReflectance
                      ? 'bg-green-100 text-green-800 hover:bg-green-200'
                      : 'bg-gray-200 text-gray-500 cursor-not-allowed'
                }`}
                title={validation.isGoodForReflectance ? "Select as reflectance data" : "Invalid for reflectance data - must be 3-dimensional"}
              >
                R
              </button>
            </div>
          )}
        </div>
        
        {/* Node Details */}
        {isSelectable && (
          <div className="ml-6 text-xs text-gray-600">
            {node.shape && (
              <span>Shape: [{node.shape.join(', ')}] ({node.shape.length}D) </span>
            )}
            {node.size && (
              <span>Size: {node.size.toLocaleString()} </span>
            )}
            {node.dataType && (
              <span>Type: {node.dataType} </span>
            )}
            {/* Validation status */}
            {node.shape && (
              <div className="mt-1">
                <span className={validation.isGoodForWavelength ? 'text-blue-600' : 'text-gray-400'}>
                  λ: {validation.isGoodForWavelength ? 'Valid for wavelength' : 'Invalid (need vector)'}
                </span>
                {' • '}
                <span className={validation.isGoodForReflectance ? 'text-green-600' : 'text-gray-400'}>
                  R: {validation.isGoodForReflectance ? 'Valid for reflectance' : 'Invalid (need 3D)'}
                </span>
              </div>
            )}
          </div>
        )}
        
        {/* Children */}
        {hasChildren && isExpanded && (
          <div>
            {node.children.map(child => renderNode(child, level + 1))}
          </div>
        )}
      </div>
    );
  };

  const getNodeIcon = (node) => {
    switch (node.type) {
      case 'hdf5':
      case 'netcdf':
        return '📁';
      case 'group':
        return '📂';
      case 'dataset':
      case 'variable':
        return '📊';
      case 'attributes':
        return '📋';
      case 'dimensions':
        return '📏';
      case 'attribute':
        return '🏷️';
      case 'dimension':
        return '📐';
      case 'error':
        return '❌';
      case 'unknown':
        return '❓';
      default:
        return '📄';
    }
  };

  if (!structure) {
    return <div className="p-4 text-gray-500">No file structure available</div>;
  }

  return (
    <div className="p-4 bg-white border rounded-lg">
      <h3 className="text-lg font-semibold mb-4">File Structure</h3>
      
      {/* Large file notification */}
      {structure.isLargeFile && (
        <div className="mb-4 p-3 bg-yellow-50 border border-yellow-200 rounded-lg">
          <div className="text-sm text-yellow-800">
            <strong>Large File Mode:</strong> Showing metadata only for {(structure.fileSize / 1024 / 1024 / 1024).toFixed(1)}GB file.
            {structure.headerSize && (
              <div className="mt-1">
                Used {(structure.headerSize / 1024 / 1024).toFixed(1)}MB of header data for structure analysis.
              </div>
            )}
            <div className="mt-1">
              Data will be loaded only when you select and process datasets.
            </div>
          </div>
        </div>
      )}
      
      <div className="text-sm">
        <div className="mb-2 text-xs text-gray-600">
          Select datasets for wavelength (λ) and reflectance (R) data. Wavelength data must be 1D, reflectance data must be 3D:
        </div>
        {/* Hide root level and show its children directly */}
        {structure.children && structure.children.length > 0 ? (
          structure.children.map(child => renderNode(child, 0))
        ) : (
          renderNode(structure)
        )}
      </div>
    </div>
  );
};

export default FileStructureTree;