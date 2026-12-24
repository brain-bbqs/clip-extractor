import { describe, expect, it } from "vitest";
import {
  FrameCache,
  MAX_CACHE_SIZE,
  constantRateIndex,
  enumeratedIndex,
  fpsFromSpan,
  frameCacheSize,
  modelHolds,
  nearestIndex,
} from "../../src/lib/streaming";

/** A stand-in for a decoded frame: jsdom has no ImageBitmap, and all the cache asks of one is that
 * it can be closed. */
function frame(): { close: () => void; closed: boolean } {
  const f = {
    closed: false,
    close: () => {
      f.closed = true;
    },
  };
  return f;
}

describe("FrameCache", () => {
  it("returns what it was given, and null for what it was not", () => {
    const cache = new FrameCache(4);
    const a = frame();
    cache.set(1, a);
    expect(cache.get(1)).toBe(a);
    expect(cache.get(2)).toBeNull();
    expect(cache.has(1)).toBe(true);
  });

  it("closes the frame decoded longest ago once it is over its limit", () => {
    const cache = new FrameCache(2);
    const [a, b, c] = [frame(), frame(), frame()];
    cache.set(0, a);
    cache.set(1, b);
    cache.set(2, c);
    expect(cache.size).toBe(2);
    expect(a.closed).toBe(true);
    expect(cache.get(0)).toBeNull();
    expect(cache.get(1)).toBe(b);
    expect(cache.get(2)).toBe(c);
  });

  it("evicts by decode order, so frames read ahead of the player outlive the ones it has shown", () => {
    // A window of four decoded ahead, with the player having worked through the first three. Under
    // eviction by use the fourth (never yet read, and the very next frame wanted) would be the one
    // to go when the next window's first frame arrives; the frame shown longest ago is what goes.
    const cache = new FrameCache(4);
    const frames = [frame(), frame(), frame(), frame(), frame()];
    for (let i = 0; i < 4; i++) cache.set(i, frames[i]);
    cache.get(0);
    cache.get(1);
    cache.get(2);
    cache.set(4, frames[4]);
    expect(frames[0].closed).toBe(true);
    expect(frames[3].closed).toBe(false);
    expect(cache.get(3)).toBe(frames[3]);
  });

  it("never evicts the frame it last served, which is the one on screen", () => {
    const cache = new FrameCache(2);
    const [a, b, c] = [frame(), frame(), frame()];
    cache.set(0, a);
    cache.set(1, b);
    cache.get(0);
    cache.set(2, c);
    expect(a.closed).toBe(false);
    expect(b.closed).toBe(true);
    expect(cache.get(0)).toBe(a);
  });

  it("moves that protection along with each frame served", () => {
    const cache = new FrameCache(2);
    const [a, b, c] = [frame(), frame(), frame()];
    cache.set(0, a);
    cache.set(1, b);
    cache.get(0);
    cache.get(1);
    cache.set(2, c);
    expect(a.closed).toBe(true);
    expect(b.closed).toBe(false);
  });

  it("runs a frame over its limit sooner than close the one on screen", () => {
    const cache = new FrameCache(1);
    const [a, b] = [frame(), frame()];
    cache.set(0, a);
    cache.get(0);
    cache.set(1, b);
    expect(a.closed).toBe(false);
    expect(cache.size).toBe(2);
  });

  it("keeps the frame already held and closes the duplicate, so a held bitmap stays valid", () => {
    const cache = new FrameCache(2);
    const [first, second] = [frame(), frame()];
    cache.set(0, first);
    expect(cache.set(0, second)).toBe(first);
    expect(cache.get(0)).toBe(first);
    expect(second.closed).toBe(true);
    expect(first.closed).toBe(false);
  });

  it("closes everything it holds when cleared", () => {
    const cache = new FrameCache(4);
    const [a, b] = [frame(), frame()];
    cache.set(0, a);
    cache.set(1, b);
    cache.clear();
    expect(cache.size).toBe(0);
    expect(a.closed).toBe(true);
    expect(b.closed).toBe(true);
  });
});

describe("frameCacheSize", () => {
  // The budget the app hands over is what 32 frames take at 1080p (see main.ts's FRAME_CACHE_BYTES),
  // so that picture size is where the count and the budget agree.
  const budget = 32 * 1920 * 1080 * 4;

  it("holds the same 32 frames at 1080p that the fixed count used to", () => {
    expect(frameCacheSize(1920, 1080, budget, 32)).toBe(32);
  });

  it("holds more frames of a smaller picture for the same memory", () => {
    // 1280x720 is 4/9 of the pixels, so 9/4 of the frames.
    expect(frameCacheSize(1280, 720, budget, 32)).toBe(72);
    // 640x480: enough of them that a loop several seconds long fits whole.
    expect(frameCacheSize(640, 480, budget, 32)).toBe(216);
  });

  it("never holds fewer than the floor on a picture too large for the budget", () => {
    expect(frameCacheSize(3840, 2160, budget, 32)).toBe(32);
  });

  it("stops at the ceiling however small the picture", () => {
    expect(frameCacheSize(160, 120, budget, 32)).toBe(MAX_CACHE_SIZE);
  });

  it("falls back to the floor when the picture or the budget makes no sense", () => {
    expect(frameCacheSize(0, 0, budget, 32)).toBe(32);
    expect(frameCacheSize(640, 480, 0, 32)).toBe(32);
    expect(frameCacheSize(640, 480, Number.NaN, 32)).toBe(32);
  });
});

describe("fpsFromSpan", () => {
  it("counts the intervals between the frames, not the frames", () => {
    expect(fpsFromSpan(31, 1)).toBe(30);
  });

  it("gives up on a span nothing can be measured over", () => {
    expect(fpsFromSpan(1, 1)).toBeNull();
    expect(fpsFromSpan(0, 0)).toBeNull();
    expect(fpsFromSpan(31, 0)).toBeNull();
    expect(fpsFromSpan(31, Infinity)).toBeNull();
  });
});

describe("constantRateIndex", () => {
  const index = constantRateIndex(0, 30, 1_755_850);

  it("places a frame from the rate alone, holding no list of them", () => {
    expect(index.count).toBe(1_755_850);
    expect(index.time(0)).toBe(0);
    expect(index.time(1_755_849)).toBeCloseTo(58528.3, 6);
    // The whole point: 1.76 million timestamps that never had to be read or kept.
    expect(index.times()).toBeNull();
  });

  it("carries an offset, for a track whose first frame is not at zero", () => {
    const offset = constantRateIndex(10, 30, 100);
    expect(offset.time(0)).toBe(10);
    expect(offset.time(30)).toBe(11);
  });

  it("ends a window half a frame past its last frame, which is exclusive", () => {
    const window = index.window(0, 29);
    expect(window.start).toBe(0);
    expect(window.end).toBeCloseTo(29 / 30 + 1 / 60, 9);
  });

  it("looks a frame up from halfway into it, since the file may start it a tick later than the rate does", () => {
    expect(index.seekTime(3)).toBeCloseTo(3.5 / 30, 9);
  });

  it("indexes frames in the order they are shown, so a window over them as shown ends where the other does", () => {
    const window = index.shownWindow(3, 29);
    expect(window.start).toBe(index.seekTime(3));
    expect(window.end).toBe(index.window(3, 29).end);
  });

  it("puts a decoded sample on its frame, and rejects one outside the window", () => {
    expect(index.indexAt(1, 0, 100)).toBe(30);
    // A decoder's timestamp need not match the container's to the last decimal.
    expect(index.indexAt(1.0001, 0, 100)).toBe(30);
    expect(index.indexAt(10, 0, 100)).toBeNull();
  });
});

describe("enumeratedIndex", () => {
  const times = [0, 0.1, 0.2, 0.3, 0.4];

  it("places frames from the list, and hands it back for the decode-order map", () => {
    const index = enumeratedIndex(times);
    expect(index.count).toBe(5);
    expect(index.time(3)).toBe(0.3);
    expect(index.seekTime(3)).toBe(0.3);
    expect(index.fps).toBeCloseTo(10, 9);
    expect(index.times()).toEqual(times);
  });

  it("hands back a copy, so a caller sorting it cannot corrupt the index", () => {
    const index = enumeratedIndex(times);
    index.times()!.sort((a, b) => b - a);
    expect(index.times()).toEqual([0, 0.1, 0.2, 0.3, 0.4]);
  });

  it("bounds a window by the smallest and largest timestamp, covering reordered frames", () => {
    // Decode order for a file with B-frames: the range's last packet is not its last frame.
    const index = enumeratedIndex([0, 0.3, 0.1, 0.2]);
    const window = index.window(1, 2);
    expect(window.start).toBe(0.1);
    expect(window.end).toBeGreaterThan(0.3);
  });

  it("counts a window over frames as shown by time, not by where the container stores them", () => {
    const index = enumeratedIndex([0, 0.3, 0.1, 0.2]);
    const window = index.shownWindow(1, 2);
    expect(window.start).toBe(0.1);
    expect(window.end).toBeCloseTo(0.25, 9);
    // The last frame has none after it to stop short of.
    expect(index.shownWindow(3, 3).end).toBeCloseTo(0.35, 9);
    expect(index.times()).toEqual([0, 0.3, 0.1, 0.2]);
  });

  it("stops that window short of a frame that follows closer than half the usual interval", () => {
    const window = enumeratedIndex([0, 0.1, 0.12, 0.3, 0.4]).shownWindow(0, 1);
    expect(window.end).toBeGreaterThan(0.1);
    expect(window.end).toBeLessThan(0.12);
  });

  it("still has a window to give for a frame that shares its timestamp with the next", () => {
    const window = enumeratedIndex([0, 0.1, 0.1, 0.3, 0.4]).shownWindow(1, 1);
    expect(window.start).toBe(0.1);
    expect(window.end).toBeCloseTo(0.15, 9);
  });

  it("matches a sample to its frame exactly, then by nearest within the window", () => {
    const index = enumeratedIndex(times);
    expect(index.indexAt(0.2, 0, 4)).toBe(2);
    expect(index.indexAt(0.20001, 0, 4)).toBe(2);
    expect(index.indexAt(0.4, 0, 1)).toBe(1);
  });
});

describe("modelHolds", () => {
  /** Frames every 1/30s, as `getPacket` serves them: the last one at or before the timestamp. */
  function packetsFor(count: number, fps = 30) {
    return (timestamp: number) => {
      const at = Math.min(count - 1, Math.floor(timestamp * fps + 1e-9));
      return Promise.resolve(at < 0 ? null : { timestamp: at / fps });
    };
  }

  it("accepts a file whose frames really do sit at the rate's timestamps", async () => {
    expect(await modelHolds(packetsFor(300), constantRateIndex(0, 30, 300))).toBe(true);
  });

  it("refuses a count that runs past the frames the file actually holds", async () => {
    // The rate says 400 frames; the file stops at 300, so one frame past the claimed end lands
    // nowhere near where the model says the last frame is.
    expect(await modelHolds(packetsFor(300), constantRateIndex(0, 30, 400))).toBe(false);
  });

  it("refuses a rate the frames do not follow", async () => {
    expect(await modelHolds(packetsFor(300, 25), constantRateIndex(0, 30, 300))).toBe(false);
  });

  it("refuses a file with nothing at the probed timestamps", async () => {
    expect(await modelHolds(() => Promise.resolve(null), constantRateIndex(0, 30, 300))).toBe(false);
  });
});

describe("nearestIndex", () => {
  const times = [0, 0.1, 0.2, 0.3];

  it("finds the frame a timestamp belongs to despite rounding", () => {
    expect(nearestIndex(times, 0, 3, 0.20001)).toBe(2);
  });

  it("searches only inside the range it was given", () => {
    expect(nearestIndex(times, 0, 1, 0.3)).toBe(1);
  });

  it("returns null for an empty range", () => {
    expect(nearestIndex(times, 2, 1, 0.1)).toBeNull();
  });
});
