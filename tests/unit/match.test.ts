import { describe, expect, it } from "vitest";
import { poseFileKindOf, poseSourceMeta, poseVideoMismatches, poseVideoWarnings, type LoadedVideoMeta } from "../../src/lib/match";
import type { SleapLabels, SleapVideo } from "../../src/lib/types";

/** A `.slp` whose video records the full `[frames, height, width, channels]` shape. */
function labels(video: SleapVideo, frameIndices: number[] = [0]): SleapLabels {
  return {
    skeletons: [{ name: "mouse", nodeNames: ["head"], edgeIndices: [] }],
    tracks: [],
    labeledFrames: frameIndices.map((frameIdx) => ({ frameIdx, instances: [], video })),
    videos: [video],
  };
}

const VIDEO: LoadedVideoMeta = { name: "mice.mp4", frames: 1100, width: 1024, height: 768, fps: 30 };

describe("poseSourceMeta", () => {
  it("reads the source video's shape, fps and basename", () => {
    const meta = poseSourceMeta(labels({ filename: "/data/lab/mice.mp4", shape: [1100, 768, 1024, 1], fps: 30 }));

    expect(meta).toEqual({
      filename: "mice.mp4",
      frames: 1100,
      height: 768,
      width: 1024,
      fps: 30,
      maxLabeledFrame: 0,
      videoCount: 1,
      seriesLength: null,
    });
  });

  it("takes the basename of a Windows path and of an image sequence", () => {
    expect(poseSourceMeta(labels({ filename: "C:\\data\\mice.mp4" })).filename).toBe("mice.mp4");
    expect(poseSourceMeta(labels({ filename: ["/img/000.png", "/img/001.png"] })).filename).toBe("000.png");
  });

  it("reports what is missing as null rather than guessing", () => {
    const meta = poseSourceMeta(labels({ filename: "mice.mp4" }, []));

    expect(meta).toEqual({
      filename: "mice.mp4",
      frames: null,
      height: null,
      width: null,
      fps: null,
      maxLabeledFrame: null,
      videoCount: 1,
      seriesLength: null,
    });
  });

  it("treats a zero frame count as unrecorded", () => {
    // The reader writes 0 into shape[0] when the frame count could not be resolved.
    expect(poseSourceMeta(labels({ filename: "mice.mp4", shape: [0, 768, 1024, 1] })).frames).toBeNull();
  });

  it("tracks the highest labeled frame index", () => {
    expect(poseSourceMeta(labels({ filename: "mice.mp4" }, [3, 41, 12])).maxLabeledFrame).toBe(41);
  });

  it("bounds the labeled range by the video the labels belong to", () => {
    const labeled: SleapVideo = { filename: "second.mp4", shape: [50, 768, 1024, 1] };
    const other: SleapVideo = { filename: "first.mp4", shape: [1100, 768, 1024, 1] };
    const twoVideos: SleapLabels = {
      skeletons: [],
      tracks: [],
      labeledFrames: [
        { frameIdx: 10, instances: [], video: labeled },
        { frameIdx: 900, instances: [], video: other },
      ],
      videos: [other, labeled],
    };

    const meta = poseSourceMeta(twoVideos);

    expect(meta.filename).toBe("second.mp4");
    expect(meta.frames).toBe(50);
    expect(meta.maxLabeledFrame).toBe(10);
    expect(meta.videoCount).toBe(2);
  });
});

describe("poseVideoMismatches", () => {
  it("passes a .slp that describes the loaded video", () => {
    const meta = poseSourceMeta(labels({ filename: "mice.mp4", shape: [1100, 768, 1024, 1], fps: 30 }, [0, 1099]));

    expect(poseVideoMismatches(meta, VIDEO)).toEqual([]);
  });

  it("reports a frame count that does not match", () => {
    const meta = poseSourceMeta(labels({ filename: "mice.mp4", shape: [900, 768, 1024, 1] }));

    expect(poseVideoMismatches(meta, VIDEO)).toEqual([{ field: "Frame count", pose: "900 frames", video: "1100 frames" }]);
  });

  it("reports a frame size that does not match", () => {
    const meta = poseSourceMeta(labels({ filename: "mice.mp4", shape: [1100, 480, 640, 1] }));

    expect(poseVideoMismatches(meta, VIDEO)).toEqual([{ field: "Frame size", pose: "640×480", video: "1024×768" }]);
  });

  it("reports every field that differs", () => {
    const meta = poseSourceMeta(labels({ filename: "other.mp4", shape: [900, 480, 640, 1] }));

    expect(poseVideoMismatches(meta, VIDEO).map((m) => m.field)).toEqual(["Frame count", "Frame size"]);
  });

  it("does not refuse a .slp over its recorded video name alone", () => {
    // A name is not evidence enough to refuse — a copy gets renamed between machines — so this is
    // left to the warnings below.
    const meta = poseSourceMeta(labels({ filename: "some_other_recording.mp4" }, [7]));

    expect(poseVideoMismatches(meta, VIDEO)).toEqual([]);
  });

  it("catches labels running past the end of a video whose length the .slp never recorded", () => {
    const meta = poseSourceMeta(labels({ filename: "mice.mp4" }, [0, 1100]));

    expect(poseVideoMismatches(meta, VIDEO)).toEqual([
      { field: "Labeled frames", pose: "labels up to frame 1100", video: "last frame is 1099" },
    ]);
  });

  it("does not repeat the frame count as a labeled-frame problem", () => {
    const meta = poseSourceMeta(labels({ filename: "mice.mp4", shape: [2000, 768, 1024, 1] }, [1500]));

    expect(poseVideoMismatches(meta, VIDEO)).toEqual([{ field: "Frame count", pose: "2000 frames", video: "1100 frames" }]);
  });

  it("skips every check the .slp has no metadata for", () => {
    const meta = poseSourceMeta(labels({ filename: "mice.mp4" }, [7]));

    expect(poseVideoMismatches(meta, VIDEO)).toEqual([]);
  });

  it("skips every check while the video's own metadata is still unknown", () => {
    const meta = poseSourceMeta(labels({ filename: "mice.mp4", shape: [1100, 768, 1024, 1] }));

    expect(poseVideoMismatches(meta, { name: "mice.mp4", frames: 0, width: 0, height: 0, fps: 0 })).toEqual([]);
  });

  it("refuses an .nwb whose pose series is longer than the video", () => {
    // ndx-pose samples once per frame, so samples the video has no frames for are samples of some
    // other, longer recording.
    const meta = poseSourceMeta(labels({ filename: "mice.mp4" }, [0]), 2000);

    expect(poseVideoMismatches(meta, VIDEO)).toEqual([{ field: "Pose samples", pose: "2000 samples", video: "1100 frames" }]);
  });

  it("passes an .nwb whose pose series is exactly as long as the video", () => {
    const meta = poseSourceMeta(labels({ filename: "mice.mp4" }, [0, 1099]), 1100);

    expect(poseVideoMismatches(meta, VIDEO)).toEqual([]);
  });

  it("does not refuse an .nwb whose pose series is shorter than the video", () => {
    // Could be pose for part of the video rather than pose for a different one — warned about
    // instead, below.
    const meta = poseSourceMeta(labels({ filename: "mice.mp4" }, [0]), 300);

    expect(poseVideoMismatches(meta, VIDEO)).toEqual([]);
  });
});

describe("poseVideoWarnings", () => {
  it("says nothing about a matching pair", () => {
    const meta = poseSourceMeta(labels({ filename: "mice.mp4", shape: [1100, 768, 1024, 1], fps: 30 }));

    expect(poseVideoWarnings(meta, VIDEO)).toEqual([]);
  });

  it("tolerates an fps that only differs by container rounding", () => {
    const meta = poseSourceMeta(labels({ filename: "mice.mp4", fps: 30 }));

    expect(poseVideoWarnings(meta, { ...VIDEO, fps: 29.97 })).toEqual([]);
  });

  it("warns about an fps that differs outright", () => {
    const meta = poseSourceMeta(labels({ filename: "mice.mp4", fps: 60 }));

    expect(poseVideoWarnings(meta, VIDEO)).toEqual(["The .slp records 60.00 fps; the video reports 30.00 fps."]);
  });

  it("warns about a differently named video without refusing it", () => {
    const meta = poseSourceMeta(labels({ filename: "/data/some_other_recording.mp4", shape: [1100, 768, 1024, 1] }));

    expect(poseVideoWarnings(meta, VIDEO)).toEqual([
      'The .slp was labeled against "some_other_recording.mp4", but the loaded video is "mice.mp4".',
    ]);
    expect(poseVideoMismatches(meta, VIDEO)).toEqual([]);
  });

  it("warns about a re-encode too, since the container is part of the name", () => {
    const meta = poseSourceMeta(labels({ filename: "mice.avi" }));

    expect(poseVideoWarnings(meta, VIDEO)).toEqual(['The .slp was labeled against "mice.avi", but the loaded video is "mice.mp4".']);
  });

  it("ignores the directory the .slp was labeled in", () => {
    const meta = poseSourceMeta(labels({ filename: "/some/other/machine/mice.mp4" }));

    expect(poseVideoWarnings(meta, VIDEO)).toEqual([]);
  });

  it("notes that a multi-video .slp was checked against one of its videos", () => {
    const labeled: SleapVideo = { filename: "mice.mp4" };
    const twoVideos: SleapLabels = {
      skeletons: [],
      tracks: [],
      labeledFrames: [{ frameIdx: 0, instances: [], video: labeled }],
      videos: [labeled, { filename: "other.mp4" }],
    };

    expect(poseVideoWarnings(poseSourceMeta(twoVideos), VIDEO)).toEqual([
      "The .slp references 2 videos; it was checked against the one its labels belong to.",
    ]);
  });

  it("names the format the reader actually dropped", () => {
    const meta = poseSourceMeta(labels({ filename: "some_other_recording.mp4" }));

    expect(poseVideoWarnings(meta, VIDEO, ".nwb")).toEqual([
      'The .nwb was labeled against "some_other_recording.mp4", but the loaded video is "mice.mp4".',
    ]);
  });

  it("says so when an .nwb's pose series does not cover the whole video", () => {
    const meta = poseSourceMeta(labels({ filename: "mice.mp4" }, [0]), 300);

    expect(poseVideoWarnings(meta, VIDEO, ".nwb")).toEqual(["The .nwb holds 300 pose samples for a video of 1100 frames."]);
  });

  it("says nothing about a pose series that covers the video exactly", () => {
    const meta = poseSourceMeta(labels({ filename: "mice.mp4" }, [0]), 1100);

    expect(poseVideoWarnings(meta, VIDEO, ".nwb")).toEqual([]);
  });
});

describe("poseFileKindOf", () => {
  it.each([
    ["labels.slp", ".slp"],
    ["predictions.nwb", ".nwb"],
    ["labels.h5", ".slp"],
    ["labels.hdf5", ".slp"],
    ["LABELS.NWB", ".nwb"],
    ["session.v2.slp", ".slp"],
  ] as const)("reads %s as a %s file", (name, kind) => {
    expect(poseFileKindOf(name)).toBe(kind);
  });

  it.each(["clip.mp4", "labels", "labels.nwb?download=1", "labels.slp.txt", ""])("takes %j for no pose file at all", (name) => {
    expect(poseFileKindOf(name)).toBeNull();
  });
});
