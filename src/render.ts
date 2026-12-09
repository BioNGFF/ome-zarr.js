import * as zarr from "zarrita";

import { Axis, Channel, Color } from "./types/ome";
import {
  getDefaultVisibilities,
  hexToRGB,
  getDefaultRgbColors,
  getMinMaxValues,
  getSlices,
  getHistogram,
  boostContrast,
  resolveAxesNames,
  resolveYXDimIndices,
  MAX_CHANNELS,
  FILL_VALUE_KEY,
} from "./utils";

export type Blending = "additive" | "translucent";

// Default (C-order) strides for a shape, used when a chunk doesn't carry its
// own `stride` (e.g. hand-built fake chunks in tests).
function cOrderStrides(shape: number[]): number[] {
  const stride = new Array(shape.length).fill(1);
  for (let i = shape.length - 2; i >= 0; i--) {
    stride[i] = stride[i + 1] * shape[i + 1];
  }
  return stride;
}

export function renderChunk(
  chunk: zarr.Chunk<zarr.NumberDataType | zarr.BigintDataType>,
  transferFunc: (value: number) => Color,
  options?: {
    dst?: Uint8ClampedArray;
    blending?: Blending;
    // Which of chunk.shape/chunk.stride is the row (y/height) vs column (x/width)
    // dimension. Defaults to [0, 1], i.e. chunk.shape = [height, width].
    rowDim?: number;
    colDim?: number;
  }
): Uint8ClampedArray {
  // Core rendering function. Takes a chunk, and a function that maps intensity values to colors,
  // and renders to an RGBA array, according to the blending mode.
  // If target is provided, it is used as the initial RGBA array, and blended with the new colors.
  const { dst, blending = "additive", rowDim = 0, colDim = 1 } = options ?? {};

  const stride = chunk.stride ?? cOrderStrides(chunk.shape);
  const height = chunk.shape[rowDim];
  const width = chunk.shape[colDim];
  const rowStride = stride[rowDim];
  const colStride = stride[colDim];
  const data = dst ?? new Uint8ClampedArray(4 * height * width).fill(0);
  let i = 0;
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      // ! in this line suppresses TypeScript error about possible undefined
      const value = Number(chunk.data[row * rowStride + col * colStride]!);
      const [r, g, b, alpha = 255] = transferFunc(value);
      const alphaSrc = data[i + 3] / 255;
      const alphaDst = (alpha ?? 255) / 255;
      if (blending === "additive") {
        // Additive blending: ADD to existing color (modified by existing alpha)
        data[i] = Math.min(data[i] * alphaSrc + r, 255);
        data[i + 1] = Math.min(data[i + 1] * alphaSrc + g, 255);
        data[i + 2] = Math.min(data[i + 2] * alphaSrc + b, 255);
        data[i + 3] = Math.min(alphaSrc + alphaDst, 1.0) * 255;
      } else if (blending === "translucent") {
        // A over B (Porter & Duff, 1984)
        // https://en.wikipedia.org/wiki/Alpha_compositing
        data[i] = r * alphaDst + data[i] * alphaSrc * (1 - alphaDst);
        data[i + 1] =
          g * alphaDst + data[i + 1] * alphaSrc * (1 - alphaDst);
        data[i + 2] =
          b * alphaDst + data[i + 2] * alphaSrc * (1 - alphaDst);
        data[i + 3] = (alphaDst + alphaSrc * (1 - alphaDst)) * 255;
      } else {
        throw new Error("Invalid blending mode");
      }
      i += 4;
    }
  }
  return data;
}

export function renderChunkWithLUT(
  chunk: zarr.Chunk<zarr.NumberDataType | zarr.BigintDataType>,
  lut: Color[],
  options?: {
    dst?: Uint8ClampedArray;
    blending?: Blending;
    range?: [number, number];
    rowDim?: number;
    colDim?: number;
  }
): Uint8ClampedArray {
  // LUT is an array of [r,g,b] or [r,g,b,a] colors, from "darkest" to "brightest"
  // The intensity value from the chunk is mapped to a color in the LUT, scaling
  // over the min/max range if provided.
  // If no range is provided, chunk values are used directly as indices into the LUT.
  // Values less than 0 are clamped to the first value in the LUT.
  // Values greater than the length of the LUT are "modulo" the LUT length,
  // so the LUT will repeat, excluding the FIRST value which is reserved for 0 values.
  // e.g. if LUT has 256 values, and chunk value is 257, it will use LUT[1].
  const bins = lut.length - 1;
  const { dst, blending = "additive", rowDim, colDim } = options ?? {};

  let transferFunc: (value: number) => Color;
  if (options?.range) {
    const range = options.range;
    const [min, max] = range;
    const diff = max - min;
    // A constant plane (min === max) would divide by zero, so use the first LUT value
    if (diff === 0) {
      transferFunc = () => lut[0];
    } else {
      transferFunc = function(value: number): Color {
        if (value < min) value = min;
        if (value > max) value = max;
        value = Math.round((bins * (value - min)) / diff);
        return lut[value];
      }
    }
  } else {
    transferFunc = function(value: number): Color {
      if (value <= 0) return lut[0];
      const index = ((value - 1) % bins) + 1;
      return lut[index];
    }
  }

  return renderChunk(chunk, transferFunc, { dst, blending, rowDim, colDim });
}

export function renderChunkWithColormap(
  chunk: zarr.Chunk<zarr.NumberDataType | zarr.BigintDataType>,
  colormap: Map<number, Color>,
  options?: {
    dst?: Uint8ClampedArray;
    blending?: Blending;
    fillValue?: Color;
    rowDim?: number;
    colDim?: number;
  }
): Uint8ClampedArray {
  // The intensity value from the chunk is used to lookup a color in the colormap,
  // which is a Map of value -> [r,g,b] or [r,g,b,a].
  // If not found, the fillValue is used (default [0,0,0,0])
  const {
    dst,
    blending = "additive",
    fillValue = [0, 0, 0, 0],
    rowDim,
    colDim,
  } = options ?? {};

  function transferFunc(value: number): Color {
    return colormap.get(value) ?? fillValue;
  }

  return renderChunk(chunk, transferFunc, { dst, blending, rowDim, colDim });
}

export async function renderArray(
  arr: zarr.Array<any, zarr.Readable>,
  axes: Axis[],
  channels: Channel[] | null | undefined,
  sliceIndices: { [k: string]: number | [number, number] | undefined },
  autoBoost: boolean,
  options?: { signal?: AbortSignal, calcMinMaxForRange?: boolean, version?: string }
): Promise<{
  data: Uint8ClampedArray;
  width: number;
  height: number;
}> {
  const { signal, calcMinMaxForRange, version } = options ?? {};
  signal?.throwIfAborted();

  let shape = arr.shape;

  // NB: v0.2 no axes. v0.3 is just list of 'x', 'y', 'z', 'c', 't'.
  // v0.4 onwards is list of Axis objects. resolveAxesNames maps each dim to a
  // role (t/c/z/y/x) and right-aligns synthesized legacy axes against the shape.
  let axesNames = resolveAxesNames(axes, shape.length, version);
  // slices keyed by an axis' own name (e.g. {depth: 5}) keep working
  sliceIndices = { ...sliceIndices };
  axes?.slice(-shape.length).forEach((a, i) => {
    const name = a.name || a.toString();
    if (name in sliceIndices && name !== axesNames[i]) sliceIndices[axesNames[i]] = sliceIndices[name];
  });
  let chDim = axesNames.indexOf("c");
  let channel_count = shape[chDim] || 1;

  // The per-channel selection below (getSlices) keeps x and y as full-range
  // slices and collapses every other axis to a fixed index, so the resulting
  // 2D chunk retains just the relative order of x and y from the full array.
  // rowDim/colDim locate those two survivors within that 2D chunk.
  let { yDim, xDim } = resolveYXDimIndices(axes, shape.length);
  let rowDim = yDim < xDim ? 0 : 1;
  let colDim = 1 - rowDim;
  let visibilities;
  // list of [r,g,b] colors
  let rgbColors: Array<[number, number, number]>;
  let lutsOrColorMaps: (Color[] | Map<number, Color> | undefined)[] = [];
  let inverteds: Array<boolean> | undefined = undefined;

  // If we have 'omero', use it for channel rgbColors and visibilities
  if (channels) {
    let active_count = 0;
    visibilities = channels.map((ch) => {
      if (ch.active == undefined) {
        ch.active = true;
      }
      active_count += ch.active ? 1 : 0;
      return ch.active && active_count <= MAX_CHANNELS;
    });
    rgbColors = channels.map((ch) => hexToRGB(ch.color));
    lutsOrColorMaps = channels.map((ch) =>
      ("lut" in ch && ch.lut) ? (ch.lut as Color[]) : "colorMap" in ch ? (ch.colorMap as Map<number, Color>) : undefined
    );
  } else {
    visibilities = getDefaultVisibilities(channel_count);
    rgbColors = getDefaultRgbColors(channel_count, visibilities);
  }
  // filter for active channels
  let activeChannelIndices: number[] = visibilities.reduce(
    (prev: number[], active, index) => {
      if (active) prev.push(index);
      return prev;
    },
    []
  );
  rgbColors = activeChannelIndices.map((chIndex: number) => rgbColors[chIndex]);
  inverteds = activeChannelIndices.map((chIndex: number) =>
    Boolean(channels?.[chIndex]?.inverted)
  );
  if (lutsOrColorMaps !== undefined) {
    lutsOrColorMaps = lutsOrColorMaps.filter((_, index) => activeChannelIndices.includes(index));
  }

  let chSlices = getSlices(
    activeChannelIndices,
    shape,
    axesNames,
    sliceIndices
  );

  // Wait for all chunks to be fetched...
  let promises = chSlices.map((chSlice: any) =>
    zarr.get(arr, chSlice, { opts: { signal } })
  );
  let ndChunks = await Promise.all(promises);
  signal?.throwIfAborted();

  // Use start/end values from 'omero' if available, otherwise calculate min/max
  let ranges = activeChannelIndices.map(
    (chIndex: number, i: number): [number, number] | undefined => {
      if (channels && channels[chIndex]) {
        let chOmero = channels[chIndex];
        if (
          chOmero?.window?.start !== undefined &&
          chOmero?.window?.end !== undefined
        ) {
          return [chOmero.window.start, chOmero.window.end];
        }
      }
      if (calcMinMaxForRange) {
        return getMinMaxValues(ndChunks[i]);
      }
      return undefined;
    }
  );

  let data = renderChunks(
    ndChunks,
    ranges,
    rgbColors,
    lutsOrColorMaps,
    inverteds,
    autoBoost,
    { rowDim, colDim }
  );

  const height = ndChunks[0].shape[rowDim];
  const width = ndChunks[0].shape[colDim];
  return { data, width, height };
}

export function renderChunks(
  ndChunks: any,
  ranges: Array<[number, number] | undefined>,
  colors: Array<[number, number, number]>,
  lutsOrColorMaps: Array<Color[] | Map<number, Color> | undefined> | undefined,
  inverteds: Array<boolean> | undefined,
  autoBoost: boolean = false,
  options?: { rowDim?: number; colDim?: number }
): Uint8ClampedArray {
  const { rowDim, colDim } = options ?? {};
  // Render the given chunks (one per channel) to an RGBA array, using the provided colors and ranges for each channel.
  // If lutsOrColorMaps are provided, they are used instead of the colors.
  // NB: If any ranges are undefined, the pixel values are used as indices into the LUT (or LUT created from the color).
  // A LUT is an array of [r,g,b] or [r,g,b,a] colors, from "darkest" to "brightest". Range is scaled over the min/max values
  // for the channel, and values outside the range are clamped to the first/last value in the LUT.
  // A colormap is a Map of value -> [r,g,b] or [r,g,b,a].
  // If inverteds is provided, the LUTs or colors will be reversed for channels where inverteds[i] is true.

  let masterLutsMaps = colors.map((color, i) => {
    let lutOrMap = lutsOrColorMaps?.length ? lutsOrColorMaps[i] : undefined;
    // If no LUT or colormap is provided, create a default LUT based on the channel color
    if (!lutOrMap) {
      lutOrMap = Array.from({ length: 256 }, (_, i) => [color[0] * i/255, color[1] * i/255, color[2] * i/255, 255]);
    }
    if (inverteds && inverteds[i] && Array.isArray(lutOrMap)) {
      lutOrMap = lutOrMap.reverse() as Color[];
    }
    return lutOrMap;
  });

  let start = performance.now();

  let rgba: Uint8ClampedArray;
  // init the rgba array with first channel, then blend in subsequent channels
  if (masterLutsMaps[0] instanceof Map) {
    let colorMap = masterLutsMaps[0] as Map<number, Color>;
    let fillValue: Color | undefined = colorMap.get(FILL_VALUE_KEY);
    rgba = renderChunkWithColormap(ndChunks[0], colorMap as Map<number, Color>, { fillValue, rowDim, colDim });
  } else {
    rgba = renderChunkWithLUT(ndChunks[0], masterLutsMaps[0] as Color[], { range: ranges[0], rowDim, colDim });
  }
  for (let i = 1; i < ndChunks.length; i++) {
    if (masterLutsMaps[i] instanceof Map) {
      let colorMap = masterLutsMaps[i] as Map<number, Color>;
      let fillValue: Color | undefined = colorMap.get(Infinity);
      let channelRgba = renderChunkWithColormap(ndChunks[i], colorMap, { blending: "additive", dst: rgba, fillValue, rowDim, colDim });
      rgba = channelRgba;
    } else {
      let channelRgba = renderChunkWithLUT(ndChunks[i], masterLutsMaps[i] as Color[], { blending: "additive", dst: rgba, range: ranges[i], rowDim, colDim });
      rgba = channelRgba;
    }
  }

  if (performance.now() - start < 100 && autoBoost) {
    let bins = 5;
    let hist = getHistogram(rgba, bins);
    // If top bin, has less than 1% of pixesl, boost contrast
    if (hist[bins - 1] < 1) {
      let factor = 2;
      rgba = boostContrast(rgba, factor);
    }
  }
  return rgba;
}
