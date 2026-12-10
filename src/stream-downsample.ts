// Bound intervals_get_activity_streams responses. A multi-hour
// activity at 1Hz across ~10 streams serializes to megabytes, which
// bloats the assistant's context and risks the same Durable Object
// memory resets the library-list cap fixed (Nov/Dec 2026). Streams
// longer than maxPoints are stride-sampled (first and last points
// always kept); the caller is told via the result wrapper so nobody
// mistakes downsampled data for full-rate. Pure, no imports, so it
// stays unit-testable under node --test.

export const DEFAULT_STREAM_MAX_POINTS = 10_000;
export const MAX_STREAM_MAX_POINTS = 50_000;

export interface DownsampleResult {
  data: unknown;
  downsampled: boolean;
  originalPoints: number;
  returnedPoints: number;
  stride: number;
}

function strideSample(values: unknown[], maxPoints: number): unknown[] {
  const stride = Math.ceil(values.length / maxPoints);
  const out: unknown[] = [];
  for (let i = 0; i < values.length; i += stride) out.push(values[i]);
  if (out[out.length - 1] !== values[values.length - 1]) {
    out.push(values[values.length - 1]);
  }
  return out;
}

export function downsampleStreams(
  data: unknown,
  maxPoints: number,
): DownsampleResult {
  const passthrough: DownsampleResult = {
    data,
    downsampled: false,
    originalPoints: 0,
    returnedPoints: 0,
    stride: 1,
  };
  if (!Array.isArray(data)) return passthrough;

  let originalPoints = 0;
  let returnedPoints = 0;
  let stride = 1;
  let downsampled = false;

  const streams = data.map((stream) => {
    if (
      stream === null ||
      typeof stream !== "object" ||
      !Array.isArray((stream as { data?: unknown }).data)
    ) {
      return stream;
    }
    const values = (stream as { data: unknown[] }).data;
    originalPoints = Math.max(originalPoints, values.length);
    if (values.length <= maxPoints) {
      returnedPoints = Math.max(returnedPoints, values.length);
      return stream;
    }
    downsampled = true;
    stride = Math.max(stride, Math.ceil(values.length / maxPoints));
    const sampled = strideSample(values, maxPoints);
    returnedPoints = Math.max(returnedPoints, sampled.length);
    return { ...(stream as Record<string, unknown>), data: sampled };
  });

  if (!downsampled) return { ...passthrough, originalPoints, returnedPoints };
  return { data: streams, downsampled, originalPoints, returnedPoints, stride };
}
