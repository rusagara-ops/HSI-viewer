export function detectBandAxis(shape, bandCount) {
  if (!shape || shape.length !== 3) return 2;
  if (shape[0] === bandCount) return 0;
  if (shape[1] === bandCount) return 1;
  if (shape[2] === bandCount) return 2;
  return shape.indexOf(Math.min(...shape));
}

export function resolveBandAxis(shape, wavelengthBandCount) {
  if (!shape || shape.length !== 3) return 2;
  if (Number.isFinite(wavelengthBandCount) && wavelengthBandCount > 0) {
    const idx = shape.indexOf(wavelengthBandCount);
    if (idx !== -1) return idx;
  }
  return detectBandAxis(shape, Math.min(...shape));
}

export function resolveBandAxisChoice(shape, wavelengthBandCount, bandAxisChoice) {
  if (bandAxisChoice !== null && bandAxisChoice !== undefined && bandAxisChoice !== 'auto') {
    const axis = Number(bandAxisChoice);
    if (Number.isInteger(axis) && axis >= 0 && axis < (shape?.length ?? 3)) {
      return axis;
    }
  }
  return resolveBandAxis(shape, wavelengthBandCount);
}

export function bandAxisOptionLabel(shape, axis, wavelengthBandCount, autoAxis) {
  const dim = shape[axis];
  const position = axis === 0 ? 'first' : axis === shape.length - 1 ? 'last' : 'middle';
  const wlMatch =
    Number.isFinite(wavelengthBandCount) && dim === wavelengthBandCount
      ? ' — matches wavelength count'
      : '';
  const autoTag = axis === autoAxis ? ' — recommended' : '';
  return `Axis ${axis} (${position}): ${dim}${wlMatch}${autoTag}`;
}

export function deriveSpatialDimensions(shape, bandAxis) {
  const bands = shape[bandAxis];
  const spatial = shape.filter((_, i) => i !== bandAxis);
  return {
    height: spatial[0],
    width: spatial[1],
    bands,
    bandAxis,
  };
}

export function findDatasetNode(structure, path) {
  if (!structure || !path) return null;
  if (structure.path === path) return structure;
  if (structure.children) {
    for (const child of structure.children) {
      const found = findDatasetNode(child, path);
      if (found) return found;
    }
  }
  return null;
}
