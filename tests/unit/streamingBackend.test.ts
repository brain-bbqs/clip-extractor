import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StreamingVideoBackend, UndecodableCodecError, openStreamingBlob, openStreamingUrl } from "../../src/lib/streaming";
import { InterruptedError } from "@brain-bbqs/utils";

// Covers the backend against a stand-in for mediabunny: what it asks the container for while
// opening a file (the whole point of the module; see its header), and how it serves frames out of
// what it decoded.

interface FakeSample {
  timestamp: number;
  closed: boolean;
  close(): void;
  /** Quarter turns the container asks for, in degrees, already applied to the display size. */
  rotation: number;
  /** Whether the container asks for the frame to be mirrored once turned. */
  flip: boolean;
  displayWidth: number;
  displayHeight: number;
  draw(ctx: unknown, x: number, y: number): void;
  toVideoFrame(): { close(): void };
  /** A decoded frame's WebCodecs pixel format, on a fake set up to name one. */
  format?: string;
}

const harness = vi.hoisted(() => ({
  /** Packet timestamps the fake container reports, in decode order. */
  timestamps: [] as number[],
  /** What the header records as the track's duration, or null when it records none. */
  metadataDuration: null as number | null,
  /** The rate a prefix scan measures. */
  packetRate: 0,
  /** The options the backend passed to `EncodedPacketSink.packets()`. */
  packetOptions: null as Record<string, unknown> | null,
  /** How many packets the backend actually walked: the cost the constant-rate path avoids. */
  packetsWalked: 0,
  /** How many packets `computePacketStats()` was asked to measure over. */
  statsTarget: null as number | null,
  track: null as unknown,
  disposed: 0,
  /** Timestamps of the frames `getSample()` handed back. */
  sampled: [] as number[],
  /** Windows `samples()` was called with. */
  windows: [] as { start: number; end: number }[],
  /** Set by a test to hand out range samples one at a time. */
  gate: null as null | { next: () => Promise<FakeSample | null> },
  /** Whoever the backend has watching the source's reads. */
  readListeners: [] as ((range: { start: number; end: number }) => void)[],
  /** Bytes the fake container reports reading per packet it is asked for: how a seek that is
   * really a walk through the file shows up from outside. */
  bytesPerPacket: 0,
  /** What the source says the whole file is, or null for one that will not say. */
  sourceSize: null as number | null,
  /** The WebCodecs pixel format decoded samples carry, or null for a fake that names none. */
  sampleFormat: null as string | null,
  /** The rotation the track asks for, which decoded samples carry too. */
  sampleRotation: 0,
  /** Whether the track asks to be mirrored, which decoded samples carry too. */
  sampleFlip: false,
  /** How many video tracks the file holds. */
  videoTracks: 1,
  /** What the samples' `draw()` was called with. */
  drawn: [] as { ctx: unknown; x: number; y: number }[],
  /** Timestamps `getKeyPacket()` was asked for: the seeks a stream copy starts from. */
  keyPacketAsked: [] as number[],
  /** Where the fake container puts the keyframe at or before any asked timestamp, or null for a
   * container that reports none. */
  keyPacketTimestamp: null as number | null,
  /** What the last `Conversion.init` was configured with. */
  conversionOptions: null as Record<string, unknown> | null,
  /** Whether the fake conversion considers itself able to run, and why not when it cannot. */
  conversionValid: true,
  discardedReasons: [] as string[],
  /** What `execute()` leaves in the output's BufferTarget, or a throw of its own. */
  outputBuffer: null as ArrayBuffer | null,
  executeError: null as unknown,
  /** Progress fractions the fake conversion reports while executing. */
  executeProgress: [] as number[],
  cancelled: 0,
}));

/** Reports `bytes` read from the source, as mediabunny does while it works through a container. */
function reportRead(bytes: number): void {
  if (!bytes) return;
  for (const listener of harness.readListeners) listener({ start: 0, end: bytes });
}

/** The last frame to start at or before `timestamp`, which is how mediabunny looks one up. */
function lastFrameBy(timestamp: number): number | undefined {
  return harness.timestamps.filter((t) => t <= timestamp + 1e-9).sort((a, b) => b - a)[0];
}

function sample(timestamp: number): FakeSample {
  const s: FakeSample = {
    timestamp,
    closed: false,
    close: () => {
      s.closed = true;
    },
    rotation: harness.sampleRotation,
    flip: harness.sampleFlip,
    displayWidth: harness.sampleRotation % 180 === 0 ? 320 : 240,
    displayHeight: harness.sampleRotation % 180 === 0 ? 240 : 320,
    draw: (ctx, x, y) => {
      harness.drawn.push({ ctx, x, y });
    },
    toVideoFrame: () => ({ close: () => {} }),
    ...(harness.sampleFormat ? { format: harness.sampleFormat } : {}),
  };
  return s;
}

vi.mock("mediabunny", () => {
  class FakeSource {
    getSizeOrNull(): Promise<number | null> {
      return Promise.resolve(harness.sourceSize);
    }
    on(_event: string, listener: (range: { start: number; end: number }) => void): () => void {
      harness.readListeners.push(listener);
      return () => {
        harness.readListeners = harness.readListeners.filter((l) => l !== listener);
      };
    }
  }
  return {
    ALL_FORMATS: [],
    UrlSource: class extends FakeSource {},
    BlobSource: class extends FakeSource {},
    Input: class {
      getPrimaryVideoTrack(): Promise<unknown> {
        return Promise.resolve(harness.track);
      }
      getVideoTracks(): Promise<unknown[]> {
        return Promise.resolve(Array(harness.videoTracks).fill(harness.track));
      }
      dispose(): void {
        harness.disposed++;
      }
    },
    EncodedPacketSink: class {
      async *packets(_start: unknown, _end: unknown, options: Record<string, unknown>): AsyncGenerator<unknown> {
        harness.packetOptions = options;
        for (const timestamp of harness.timestamps) {
          harness.packetsWalked++;
          reportRead(harness.bytesPerPacket);
          yield { timestamp };
        }
      }
      getFirstPacket(): Promise<{ timestamp: number } | null> {
        const first = harness.timestamps[0];
        return Promise.resolve(first === undefined ? null : { timestamp: first });
      }
      getPacket(timestamp: number): Promise<{ timestamp: number; duration: number } | null> {
        // A container with nothing to seek by walks to the packet instead, which is what the bytes
        // reported here stand for.
        reportRead(harness.bytesPerPacket);
        const at = lastFrameBy(timestamp);
        return Promise.resolve(at === undefined ? null : { timestamp: at, duration: 0.1 });
      }
      getKeyPacket(timestamp: number): Promise<{ timestamp: number } | null> {
        harness.keyPacketAsked.push(timestamp);
        return Promise.resolve(harness.keyPacketTimestamp === null ? null : { timestamp: harness.keyPacketTimestamp });
      }
    },
    Mp4OutputFormat: class {},
    Quality: class {
      constructor(readonly level: string) {}
    },
    BufferTarget: class {
      buffer: ArrayBuffer | null = null;
    },
    Output: class {
      target: { buffer: ArrayBuffer | null };
      constructor({ target }: { target: { buffer: ArrayBuffer | null } }) {
        this.target = target;
      }
    },
    Conversion: {
      init(options: Record<string, unknown>): Promise<unknown> {
        harness.conversionOptions = options;
        const conversion = {
          isValid: harness.conversionValid,
          discardedTracks: harness.discardedReasons.map((reason) => ({ reason })),
          onProgress: null as ((fraction: number) => void) | null,
          execute: () => {
            for (const fraction of harness.executeProgress) conversion.onProgress?.(fraction);
            if (harness.executeError) return Promise.reject(harness.executeError);
            (options.output as { target: { buffer: ArrayBuffer | null } }).target.buffer = harness.outputBuffer;
            return Promise.resolve();
          },
          cancel: () => {
            harness.cancelled++;
            return Promise.resolve();
          },
        };
        return Promise.resolve(conversion);
      },
    },
    VideoSampleSink: class {
      getSample(timestamp: number): Promise<FakeSample | null> {
        const at = lastFrameBy(timestamp);
        if (at === undefined) return Promise.resolve(null);
        harness.sampled.push(at);
        return Promise.resolve(sample(at));
      }
      async *samples(start: number, end: number): AsyncGenerator<FakeSample> {
        harness.windows.push({ start, end });
        if (harness.gate) {
          for (;;) {
            const next = await harness.gate.next();
            if (!next) return;
            yield next;
          }
        }
        for (const timestamp of harness.timestamps) {
          if (timestamp >= start && timestamp < end) yield sample(timestamp);
        }
      }
    },
  };
});

/** A frame's worth of stand-in for the ImageBitmap jsdom does not have. */
interface FakeBitmap {
  frame: unknown;
  closed: boolean;
  close(): void;
}

let bitmaps: FakeBitmap[] = [];

/** Makes a stand-in bitmap of `frame`, and keeps it where a test can see what became of it. */
function fakeBitmap(frame: unknown): FakeBitmap {
  const bitmap: FakeBitmap = {
    frame,
    closed: false,
    close: () => {
      bitmap.closed = true;
    },
  };
  bitmaps.push(bitmap);
  return bitmap;
}

/** The canvas a turned frame is drawn on, which jsdom does not have either. Its context and the
 * bitmap taken off it both name the canvas they came from. */
class FakeOffscreenCanvas {
  constructor(
    readonly width: number,
    readonly height: number,
  ) {}
  getContext(): { canvas: FakeOffscreenCanvas } {
    return { canvas: this };
  }
  transferToImageBitmap(): FakeBitmap {
    return fakeBitmap(this);
  }
}

beforeEach(() => {
  // A five-frame track at 10fps whose header records where it ends: the constant-rate case, which
  // is what nearly every real recording is.
  harness.timestamps = [0, 0.1, 0.2, 0.3, 0.4];
  harness.metadataDuration = 0.5;
  harness.packetRate = 10;
  harness.packetOptions = null;
  harness.packetsWalked = 0;
  harness.statsTarget = null;
  harness.track = {
    getDisplayWidth: () => Promise.resolve(320),
    getDisplayHeight: () => Promise.resolve(240),
    getCodec: () => Promise.resolve("avc"),
    canDecode: () => Promise.resolve(true),
    getDurationFromMetadata: () => Promise.resolve(harness.metadataDuration),
    computePacketStats: (target: number) => {
      harness.statsTarget = target;
      return Promise.resolve({ packetCount: 0, averagePacketRate: harness.packetRate, averageBitrate: 0 });
    },
    getCodecParameterString: () => Promise.resolve("avc1.640028"),
    getRotation: () => Promise.resolve(harness.sampleRotation),
    getFlip: () => Promise.resolve(harness.sampleFlip),
  };
  harness.disposed = 0;
  harness.sampled = [];
  harness.windows = [];
  harness.gate = null;
  harness.readListeners = [];
  harness.bytesPerPacket = 0;
  harness.sourceSize = null;
  harness.sampleFormat = null;
  harness.sampleRotation = 0;
  harness.sampleFlip = false;
  harness.videoTracks = 1;
  harness.drawn = [];
  harness.keyPacketAsked = [];
  harness.keyPacketTimestamp = null;
  harness.conversionOptions = null;
  harness.conversionValid = true;
  harness.discardedReasons = [];
  harness.outputBuffer = new TextEncoder().encode("trimmed-mp4").buffer as ArrayBuffer;
  harness.executeError = null;
  harness.executeProgress = [];
  harness.cancelled = 0;
  bitmaps = [];
  vi.stubGlobal("createImageBitmap", (frame: unknown) => Promise.resolve(fakeBitmap(frame)));
  vi.stubGlobal("OffscreenCanvas", FakeOffscreenCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Ten frames at 10fps, but for frame 3, which the file's own clock starts a little after the 0.3 the
 * rate gives it, when the last frame to have started is frame 2. It is not one of the frames the rate
 * is checked against, so the rate is what the backend goes by. */
function startFrame3Late(): void {
  harness.timestamps = [0, 0.1, 0.2, 0.301, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];
  harness.metadataDuration = 1;
}

async function open(): Promise<StreamingVideoBackend> {
  const backend = await openStreamingBlob(new Blob([]));
  // Opening probes one frame for its pixel format (see lib/streaming.ts's `open`), which is itself a
  // `getSample()` call; reset here so tests below assert only on the `getSample()` calls their own
  // getFrame()/prefetch() make, not this unrelated one from opening.
  harness.sampled = [];
  return backend;
}

describe("StreamingVideoBackend.open, on a constant-rate file", () => {
  it("takes the frame count from the recorded rate without walking a single packet", async () => {
    const backend = await open();
    // The regression this path exists for: a 16-hour recording holds 1.76 million packets, and
    // walking them blocks the tab for minutes and keeps their timestamps for as long as it is open.
    expect(harness.packetsWalked).toBe(0);
    expect(backend.numFrames).toBe(5);
    expect(backend.fps).toBe(10);
  });

  it("measures the rate over a prefix rather than the whole file", async () => {
    await open();
    expect(harness.statsTarget).toBeGreaterThan(0);
    expect(Number.isFinite(harness.statsTarget!)).toBe(true);
  });

  it("keeps no frame times at all, so nothing downstream builds a decode-order map", async () => {
    const backend = await open();
    expect(await backend.getFrameTimes()).toBeNull();
  });

  it("reports the shape the index implies", async () => {
    const backend = await open();
    expect(backend.width).toBe(320);
    expect(backend.height).toBe(240);
    expect(backend.shape).toEqual([5, 240, 320, 3]);
  });

  it("walks the packets after all when the file does not hold to the recorded rate", async () => {
    // The header claims twice the frames the packets actually run to.
    harness.metadataDuration = 1;
    const backend = await open();
    expect(harness.packetsWalked).toBe(5);
    expect(backend.numFrames).toBe(5);
    expect(await backend.getFrameTimes()).toEqual([0, 0.1, 0.2, 0.3, 0.4]);
  });
});

describe("StreamingVideoBackend.open, against a budget on what indexing may read", () => {
  // What a long archived recording does when its container does not say where its frames are: the
  // model cannot be built from the header, and finding the frames by reading them means reading the
  // recording. Over a URL that is hours of a byte count going up with no frame ever drawn, so it is
  // bounded, and what is left is a file that will not open, which someone can at least be told.
  beforeEach(() => {
    harness.metadataDuration = null;
    harness.bytesPerPacket = 400;
  });

  it("refuses a file too large to index the moment its header turns out not to say where its frames are", async () => {
    // The case the archive's long recordings hit: the header carries no duration, so the frames
    // could only be found by reading them. Answered from the header, before a packet is walked:
    // the same refusal, and just as cheap, as the one a container on the unstreamable list gets.
    harness.sourceSize = 300 * 1024 ** 3;
    await expect(openStreamingUrl("https://videos.test/recording.mkv", { maxIndexBytes: 1024 ** 3 })).rejects.toThrow(
      /not recorded in the container, and finding out would mean reading all 300\.00 GB/,
    );
    expect(harness.packetsWalked).toBe(0);
  });

  it("still walks a file small enough to be worth walking, size known or not", async () => {
    harness.sourceSize = 500 * 1024 * 1024;
    const backend = await openStreamingUrl("https://videos.test/clip.mkv", { maxIndexBytes: 1024 ** 3 });
    expect(backend.numFrames).toBe(5);
    expect(harness.packetsWalked).toBe(5);
  });

  it("gives up rather than reading past the budget to find where the frames are", async () => {
    await expect(openStreamingUrl("https://videos.test/recording.mkv", { maxIndexBytes: 1000 })).rejects.toThrow(
      /reading the file itself to find out passed/,
    );
  });

  it("says how much it was allowed to read, so the refusal above it can quote a limit", async () => {
    harness.bytesPerPacket = 700 * 1024;
    await expect(openStreamingUrl("https://videos.test/recording.mkv", { maxIndexBytes: 1024 * 1024 })).rejects.toThrow(/1\.00 MB/);
  });

  it("disposes the input it gave up on, leaving no requests behind it", async () => {
    await expect(openStreamingUrl("https://videos.test/recording.mkv", { maxIndexBytes: 1000 })).rejects.toThrow();
    expect(harness.disposed).toBe(1);
  });

  it("opens a file that fits inside the budget, walking it as before", async () => {
    const backend = await openStreamingUrl("https://videos.test/clip.mkv", { maxIndexBytes: 10_000 });
    expect(backend.numFrames).toBe(5);
  });

  it("leaves a file already on the machine unbounded, its bytes costing nothing to read", async () => {
    const backend = await open();
    expect(backend.numFrames).toBe(5);
  });

  it("bounds the checks against a recorded rate too, which walk the file just as far", async () => {
    // The rate is recorded here, so the model is built and then probed, and on a container with
    // nothing to seek by, those probes are themselves a walk from one end to the other.
    harness.metadataDuration = 0.5;
    await expect(openStreamingUrl("https://videos.test/recording.mkv", { maxIndexBytes: 500 })).rejects.toThrow(
      /reading the file itself to find out passed/,
    );
  });
});

describe("StreamingVideoBackend.open, on a file with no recorded rate", () => {
  beforeEach(() => {
    harness.metadataDuration = null;
  });

  it("falls back to walking the packets, still without loading their data", async () => {
    const backend = await open();
    expect(harness.packetOptions).toEqual({ metadataOnly: true });
    expect(harness.packetsWalked).toBe(5);
    expect(backend.numFrames).toBe(5);
    expect(backend.fps).toBeCloseTo(10, 6);
  });

  it("hands out a copy of the frame times, so a caller sorting them cannot corrupt the index", async () => {
    const backend = await open();
    const times = (await backend.getFrameTimes())!;
    times.sort((a, b) => b - a);
    expect(await backend.getFrameTimes()).toEqual([0, 0.1, 0.2, 0.3, 0.4]);
  });

  it("gives up on a track holding no frames", async () => {
    harness.timestamps = [];
    await expect(open()).rejects.toThrow(/no frames/i);
    expect(harness.disposed).toBe(1);
  });
});

describe("StreamingVideoBackend.open, refusals", () => {
  it("gives up, releasing the source, on a file with no video track", async () => {
    harness.track = null;
    await expect(openStreamingUrl("https://example.test/video.mp4")).rejects.toThrow(/no video track/i);
    expect(harness.disposed).toBe(1);
  });

  /** A track that `canDecode` answers no for, after `config` answered for its decoder configuration. */
  function undecodable(codec: string, config: () => Promise<unknown> = () => Promise.resolve({ codec })): object {
    return { getCodec: () => Promise.resolve(codec), canDecode: () => Promise.resolve(false), getDecoderConfig: config };
  }

  it("gives up on a codec that cannot be decoded, rather than on a blank player", async () => {
    harness.track = undecodable("vp9");
    await expect(open()).rejects.toThrow(/cannot decode/i);
    expect(harness.disposed).toBe(1);
  });

  it("says which codec that was in a way a caller can tell from any other failure", async () => {
    harness.track = undecodable("hevc");
    const failure = await open().catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(UndecodableCodecError);
    expect((failure as UndecodableCodecError).codec).toBe("hevc");
  });

  // mediabunny's `canDecode` catches whatever goes wrong while it looks, and answers no.
  it("does not blame the codec when what failed was reading the file", async () => {
    const lost = new TypeError("Failed to fetch");
    harness.track = undecodable("vp9", () => Promise.reject(lost));
    const failure = await open().catch((e: unknown) => e);
    expect(failure).toBe(lost);
    expect(harness.disposed).toBe(1);
  });
});

describe("StreamingVideoBackend.technical", () => {
  it("gathers what the container answered for into the shape a sidecar's technical keys take", async () => {
    harness.sampleFormat = "I420";
    const backend = await open();
    expect(backend.technical).toEqual({ codec: "avc", codecRFC6381: "avc1.640028", pixelFormat: "yuv420p", bitDepth: 8 });
  });

  // Absent, not present-and-undefined. This record is spread underneath a reading taken off a file
  // this app wrote (see lib/extract.ts's producedDetail), where a key carrying undefined would blank
  // out what that reading did establish.
  it("leaves out what the source never answered for, rather than carrying an empty key", async () => {
    harness.track = { ...(harness.track as object), getCodecParameterString: () => Promise.resolve(null) };
    const backend = await open();
    expect(backend.technical).toEqual({ codec: "avc" });
    expect(Object.keys(backend.technical)).toEqual(["codec"]);
  });
});

describe("StreamingVideoBackend's cache", () => {
  // The fake track is 320x240, so a frame of it is this many bytes as a bitmap.
  const frameBytes = 320 * 240 * 4;

  it("is sized to a memory budget at the track's own dimensions when given one", async () => {
    const backend = await openStreamingBlob(new Blob([]), { cacheSize: 4, cacheBytes: frameBytes * 10 });
    expect(backend.cacheSize).toBe(10);
  });

  it("holds the frame count it is given when no budget is", async () => {
    const backend = await openStreamingBlob(new Blob([]), { cacheSize: 4 });
    expect(backend.cacheSize).toBe(4);
  });

  it("keeps the frame being shown while a read-ahead fills the cache past it", async () => {
    // Two frames' worth of room, the first of them on screen, and a window of three read in over
    // it: everything else turns over, but the bitmap the player is drawing is never closed.
    const backend = await openStreamingBlob(new Blob([]), { cacheSize: 2 });
    const shown = await backend.getFrame(0);
    await backend.prefetch(1, 3);
    expect(bitmaps[0]).toBe(shown);
    expect(bitmaps[0].closed).toBe(false);
    expect(backend.cacheSize).toBe(2);
    expect(bitmaps.filter((b) => !b.closed)).toHaveLength(2);
  });
});

describe("StreamingVideoBackend.getFrame", () => {
  it("decodes the frame at the index's timestamp", async () => {
    const backend = await open();
    const frame = await backend.getFrame(2);
    expect(frame).toBe(bitmaps[0]);
    expect(harness.sampled).toEqual([0.2]);
  });

  it("decodes that frame and not the one before, though the file starts it later than the rate does", async () => {
    startFrame3Late();
    const backend = await open();
    expect(await backend.getFrameTimes()).toBeNull();
    await backend.getFrame(3);
    expect(harness.sampled).toEqual([0.301]);
  });

  it("serves a frame it already holds without decoding it again", async () => {
    const backend = await open();
    const first = await backend.getFrame(1);
    expect(await backend.getFrame(1)).toBe(first);
    expect(harness.sampled).toEqual([0.1]);
  });

  it("returns null outside the video, without asking the decoder", async () => {
    const backend = await open();
    expect(await backend.getFrame(-1)).toBeNull();
    expect(await backend.getFrame(5)).toBeNull();
    expect(harness.sampled).toEqual([]);
  });

  it("returns null once the backend is closed", async () => {
    const backend = await open();
    backend.close();
    expect(await backend.getFrame(0)).toBeNull();
  });
});

describe("StreamingVideoBackend, on frames stored turned or mirrored", () => {
  it("asks to be cut here rather than by ffmpeg for either, or for a second video track", async () => {
    expect((await open()).ownReaderOnly).toBe(false);
    harness.sampleRotation = 270;
    expect((await open()).ownReaderOnly).toBe(true);
    harness.sampleRotation = 0;
    harness.sampleFlip = true;
    expect((await open()).ownReaderOnly).toBe(true);
    harness.sampleFlip = false;
    harness.videoTracks = 2;
    expect((await open()).ownReaderOnly).toBe(true);
  });

  it("draws a frame that is only to be mirrored, too", async () => {
    harness.sampleFlip = true;
    const backend = await open();
    await backend.getFrame(2);
    expect(harness.drawn).toHaveLength(1);
    expect(bitmaps[0].frame).toBeInstanceOf(FakeOffscreenCanvas);
  });

  it("draws the frame upright, at the size it is displayed at", async () => {
    harness.sampleRotation = 90;
    const backend = await open();
    const frame = await backend.getFrame(2);
    expect(frame).toBe(bitmaps[0]);
    const canvas = bitmaps[0].frame as FakeOffscreenCanvas;
    expect(canvas).toBeInstanceOf(FakeOffscreenCanvas);
    expect([canvas.width, canvas.height]).toEqual([240, 320]);
    // `draw` is the one call of mediabunny's that applies the instruction.
    expect(harness.drawn).toEqual([{ ctx: { canvas }, x: 0, y: 0 }]);
  });

  it("does the same for the frames read ahead", async () => {
    harness.sampleRotation = 180;
    const backend = await open();
    await backend.prefetch(1, 3);
    expect(harness.drawn).toHaveLength(3);
    expect(bitmaps.map((b) => b.frame instanceof FakeOffscreenCanvas)).toEqual([true, true, true]);
  });

  it("takes a frame that is already upright as it is, without the canvas in between", async () => {
    const backend = await open();
    await backend.getFrame(2);
    expect(harness.drawn).toEqual([]);
    expect(bitmaps).toHaveLength(1);
    expect(bitmaps[0].frame).not.toBeInstanceOf(FakeOffscreenCanvas);
  });
});

describe("StreamingVideoBackend.prefetch", () => {
  it("decodes a window in one pass and serves it from the cache", async () => {
    const backend = await open();
    await backend.prefetch(1, 3);
    expect(harness.windows).toHaveLength(1);
    expect(harness.windows[0].start).toBeCloseTo(0.1, 9);
    expect(harness.windows[0].end).toBeCloseTo(0.35, 9);
    expect(bitmaps).toHaveLength(3);
    expect(await backend.getFrame(3)).toBe(bitmaps[2]);
    // Served from what the window decoded: nothing went back to the decoder for a single frame.
    expect(harness.sampled).toEqual([]);
  });

  it("does not re-decode a window it already holds", async () => {
    const backend = await open();
    await backend.prefetch(1, 2);
    await backend.prefetch(1, 2);
    expect(harness.windows).toHaveLength(1);
  });

  it("serves a seek into a window still being decoded as soon as that frame lands", async () => {
    const backend = await open();
    // Nothing past the first frame is released, so a getFrame() that waited on the whole window
    // rather than on its own frame would never resolve.
    let release!: (s: FakeSample | null) => void;
    let pending = new Promise<FakeSample | null>((r) => (release = r));
    harness.gate = { next: () => pending };
    const window = backend.prefetch(0, 4);
    release(sample(0));
    pending = new Promise<FakeSample | null>((r) => (release = r));
    const frame = await backend.getFrame(0);
    expect(frame).toBe(bitmaps[0]);
    expect(harness.sampled).toEqual([]);
    release(null);
    await window;
  });

  it("falls back to decoding the frame itself when the window went past without it", async () => {
    const backend = await open();
    harness.gate = { next: () => Promise.resolve(null) };
    const window = backend.prefetch(0, 4);
    expect(await backend.getFrame(0)).toBe(bitmaps[0]);
    expect(harness.sampled).toEqual([0]);
    await window;
  });
});

describe("StreamingVideoBackend.renderProxy", () => {
  interface ProxyConfig {
    audio: { discard: boolean };
    video: { forceTranscode: boolean; codec: string; width: number; height: number; fit: string; keyFrameInterval: number };
    trim: { start: number; end: number };
  }

  it("re-encodes the range frame-exact, small, with frequent key frames and no sound", async () => {
    const backend = await open();
    const blob = await backend.renderProxy(1, 3, { width: 160, height: 120, keyFrameSeconds: 0.5 });
    const config = harness.conversionOptions as unknown as ProxyConfig;
    expect(config.audio).toEqual({ discard: true });
    expect(config.video.forceTranscode).toBe(true);
    expect(config.video.codec).toBe("avc");
    expect(config.video.width).toBe(160);
    expect(config.video.height).toBe(120);
    expect(config.video.fit).toBe("contain");
    expect(config.video.keyFrameInterval).toBe(0.5);
    expect(config.trim.start).toBeCloseTo(0.1, 9);
    expect(config.trim.end).toBeCloseTo(0.35, 9);
    // Never from the key frame before the range: the copy's first frame has to be the range's.
    expect(harness.keyPacketAsked).toEqual([]);
    expect(blob.type).toBe("video/mp4");
    expect(blob.size).toBe(11);
  });

  it("gives up when told to, as the interruption it is", async () => {
    const backend = await open();
    const controller = new AbortController();
    harness.executeProgress = [0.5];
    harness.executeError = { name: "ConversionCanceledError", message: "canceled" };
    await expect(
      backend.renderProxy(0, 4, {
        width: 160,
        height: 120,
        keyFrameSeconds: 0.5,
        signal: controller.signal,
        onProgress: () => controller.abort(),
      }),
    ).rejects.toThrow(InterruptedError);
    expect(harness.cancelled).toBe(1);
  });

  it("names what the source could not be, when the conversion cannot run", async () => {
    harness.conversionValid = false;
    harness.discardedReasons = ["no_encodable_target_codec"];
    const backend = await open();
    await expect(backend.renderProxy(0, 2, { width: 160, height: 120, keyFrameSeconds: 0.5 })).rejects.toThrow(
      "This video cannot be copied for playback in the browser (no_encodable_target_codec)",
    );
  });

  it("refuses to hand back an empty copy", async () => {
    harness.outputBuffer = new ArrayBuffer(0);
    const backend = await open();
    await expect(backend.renderProxy(0, 2, { width: 160, height: 120, keyFrameSeconds: 0.5 })).rejects.toThrow(/produced nothing/);
  });

  it("refuses once the video is closed", async () => {
    const backend = await open();
    backend.close();
    await expect(backend.renderProxy(0, 2, { width: 160, height: 120, keyFrameSeconds: 0.5 })).rejects.toThrow(/closed before/);
  });
});

describe("StreamingVideoBackend.close", () => {
  it("releases the decoded frames and the source behind them", async () => {
    const backend = await open();
    await backend.prefetch(0, 2);
    expect(bitmaps.every((b) => !b.closed)).toBe(true);
    backend.close();
    expect(bitmaps.every((b) => b.closed)).toBe(true);
    expect(harness.disposed).toBe(1);
  });
});

describe("StreamingVideoBackend.extractRange", () => {
  interface ConversionConfig {
    audio: { discard: boolean };
    tracks: string;
    video: { forceTranscode: boolean; process?: unknown };
    trim: { start: number; end: number };
  }

  it("re-encodes a precise cut from the selection's own first frame, audio dropped either way", async () => {
    const backend = await open();
    const result = await backend.extractRange(1, 3, { precise: true });
    const config = harness.conversionOptions as unknown as ConversionConfig;
    expect(config.audio).toEqual({ discard: true });
    expect(config.tracks).toBe("primary");
    expect(config.video.forceTranscode).toBe(true);
    expect(config.trim.start).toBeCloseTo(0.1, 9);
    expect(config.trim.end).toBeCloseTo(0.4, 9);
    // A frame-exact cut never needs the keyframe before the selection.
    expect(harness.keyPacketAsked).toEqual([]);
    expect(result.transcoded).toBe(true);
    expect(result.start).toBeCloseTo(0.1, 9);
    expect(result.end).toBeCloseTo(0.4, 9);
    expect(result.blob.type).toBe("video/mp4");
    expect(result.blob.size).toBe(11);
  });

  it("counts the selection in the order frames are shown, in a file that stores them in another", async () => {
    harness.metadataDuration = null;
    harness.timestamps = [0, 0.3, 0.1, 0.2, 0.4];
    const backend = await open();
    const result = await backend.extractRange(1, 2, { precise: true });
    expect(result.start).toBe(0.1);
    expect(result.end).toBe(0.3);
  });

  // mediabunny shortens a cut's last frame to the end it is given.
  it("ends a cut where the next frame really starts, though the file starts it later than the rate does", async () => {
    startFrame3Late();
    const backend = await open();
    expect((await backend.extractRange(1, 2, { precise: true })).end).toBe(0.301);
  });

  it("ends a cut that takes the file's last frame when that frame does", async () => {
    const backend = await open();
    expect((await backend.extractRange(3, 4, { precise: true })).end).toBeCloseTo(0.5, 9);
  });

  it("starts a precise cut on the selection's first frame, though the file starts it later than the rate does", async () => {
    startFrame3Late();
    const backend = await open();
    expect(await backend.getFrameTimes()).toBeNull();
    const result = await backend.extractRange(3, 5, { precise: true });
    const config = harness.conversionOptions as unknown as ConversionConfig;
    expect(config.trim.start).toBe(0.301);
    expect(result.start).toBe(0.301);
    expect(result.end).toBeCloseTo(0.6, 9);
  });

  it("looks for a fast cut's keyframe from there too, since that frame may be the one", async () => {
    startFrame3Late();
    const backend = await open();
    await backend.extractRange(3, 5, { precise: false });
    expect(harness.keyPacketAsked).toEqual([0.301]);
  });

  it("copies a fast cut from the keyframe at or before the selection", async () => {
    harness.keyPacketTimestamp = 0;
    const backend = await open();
    const result = await backend.extractRange(1, 3, { precise: false });
    expect(harness.keyPacketAsked).toEqual([0.1]);
    const config = harness.conversionOptions as unknown as ConversionConfig;
    expect(config.video.forceTranscode).toBe(false);
    expect(config.trim.start).toBe(0);
    expect(result.transcoded).toBe(false);
    expect(result.start).toBe(0);
  });

  it("starts at the selection itself when the container reports no keyframe before it", async () => {
    const backend = await open();
    const result = await backend.extractRange(1, 3, { precise: false });
    expect(result.start).toBeCloseTo(0.1, 9);
  });

  it("re-encodes even a fast cut once frames have to be processed on the way through", async () => {
    const backend = await open();
    const process = (sample: unknown) => sample;
    const result = await backend.extractRange(1, 3, { precise: false, process: process as never });
    const config = harness.conversionOptions as unknown as ConversionConfig;
    expect(config.video.forceTranscode).toBe(true);
    expect(config.video.process).toBe(process);
    expect(harness.keyPacketAsked).toEqual([]);
    expect(result.transcoded).toBe(true);
  });

  it("holds the requested range to the video's own bounds", async () => {
    const backend = await open();
    const result = await backend.extractRange(-3, 99, { precise: true });
    expect(result.start).toBeCloseTo(0, 9);
    expect(result.end).toBeCloseTo(0.5, 9);
  });

  it("forwards the conversion's progress to whoever is watching", async () => {
    harness.executeProgress = [0.25, 1];
    const backend = await open();
    const fractions: number[] = [];
    await backend.extractRange(0, 4, { precise: true, onProgress: (f) => fractions.push(f) });
    expect(fractions).toEqual([0.25, 1]);
  });

  it("refuses once the video is closed", async () => {
    const backend = await open();
    backend.close();
    await expect(backend.extractRange(0, 2, { precise: true })).rejects.toThrow(/closed before the selection/);
  });

  it("refuses a range with nothing in it", async () => {
    const backend = await open();
    await expect(backend.extractRange(7, 9, { precise: true })).rejects.toThrow("There is nothing selected to extract");
  });

  it("stops before converting anything when the delivery was already stopped", async () => {
    const backend = await open();
    const controller = new AbortController();
    controller.abort();
    await expect(backend.extractRange(0, 2, { precise: true, signal: controller.signal })).rejects.toThrow(InterruptedError);
    expect(harness.conversionOptions).toBeNull();
  });

  it("names the reasons a source cannot be trimmed in the browser", async () => {
    harness.conversionValid = false;
    harness.discardedReasons = ["undecodable_source_codec"];
    const backend = await open();
    await expect(backend.extractRange(0, 2, { precise: true })).rejects.toThrow(
      "This video cannot be trimmed in the browser (undecodable_source_codec)",
    );
  });

  it("falls back to naming an unsupported source when the conversion says nothing more", async () => {
    harness.conversionValid = false;
    const backend = await open();
    await expect(backend.extractRange(0, 2, { precise: true })).rejects.toThrow(/unsupported source/);
  });

  it("cancels the conversion on a stop mid-trim, reporting it as the interruption it is", async () => {
    const backend = await open();
    const controller = new AbortController();
    harness.executeProgress = [0.5];
    harness.executeError = { name: "ConversionCanceledError", message: "canceled" };
    await expect(
      backend.extractRange(0, 4, {
        precise: true,
        signal: controller.signal,
        // Stop pressed while the trim is running: the abort tells mediabunny to cancel, whose own
        // cancellation error then comes back out of execute().
        onProgress: () => controller.abort(),
      }),
    ).rejects.toThrow(InterruptedError);
    expect(harness.cancelled).toBe(1);
  });

  it("lets a real conversion failure through untouched", async () => {
    harness.executeError = new Error("decoder crashed");
    const backend = await open();
    await expect(backend.extractRange(0, 2, { precise: true })).rejects.toThrow("decoder crashed");
  });

  it("refuses an empty trim rather than handing back a 0-byte clip", async () => {
    harness.outputBuffer = new ArrayBuffer(0);
    const backend = await open();
    await expect(backend.extractRange(0, 2, { precise: true })).rejects.toThrow(/Trimming produced an empty clip/);
  });
});
