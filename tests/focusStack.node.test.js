import { expect, test } from "vitest";
import { projectChunk } from "../src/render.ts";

test("focus projection picks the sharp plane per region", () => {
  // 2 planes of 8x8: plane 0 is sharp (checkerboard) on the left half,
  // plane 1 on the right half; flat value z+100 elsewhere.
  const n = 2, h = 8, w = 8;
  const data = new Uint16Array(n * h * w);
  for (let z = 0; z < n; z++)
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const sharp = z === 0 ? x < 4 : x >= 4;
        data[z * h * w + y * w + x] = sharp ? ((x + y) % 2) * 50 : 100 + z;
      }
  const out = projectChunk({ data, shape: [n, h, w], stride: [h * w, w, 1] }, 0, "focus");
  expect(out.shape).toEqual([h, w]);
  for (let y = 0; y < h; y++) {
    expect(out.data[y * w + 0]).toBeLessThan(100); // left from plane 0
    expect(out.data[y * w + 7]).toBeLessThan(100); // right from plane 1
  }
});
