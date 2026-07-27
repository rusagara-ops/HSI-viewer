/**
 * Validates if a pixel value is valid for hyperspectral data
 * @param {number} value - The pixel value to validate
 * @param {Object} metadata - Parsed HDR metadata
 * @returns {boolean} True if valid, false if should be ignored
 */
export function isValidPixelValue(value, metadata) {
  if (!Number.isFinite(value)) return false;

  const ignoreValue = parseFloat(metadata["data ignore value"]);
  if (!isNaN(ignoreValue) && value === ignoreValue) {
    return false;
  }

  const dataType = metadata.dataType || 12;

  // Float/double: keep finite values, including 0 / negatives.
  if (dataType === 4 || dataType === 5) {
    return true;
  }

  // Integer types: keep 0 (valid DN / reflectance floor). Reject only negatives.
  if (value < 0) return false;

  if (dataType === 12 || dataType === 2) { // 16-bit data
    // catches corrupted sensor data
    if (value > 55000) return false;

    // Max uint16 value often used as sentinel
    if (value === 65535) return false;
  }

  return true;
}

export function getDefaultDisplayRange(dataType) {
  switch (dataType) {
    case 1: return { min: 0, max: 255 };
    case 4:
    case 5: return { min: 0, max: 1 };
    case 2:
    case 12: return { min: 0, max: 65535 };
    default: return { min: 0, max: 65535 };
  }
}
