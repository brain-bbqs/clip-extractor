import { describe, expect, it } from "vitest";
import {
  audioTechnicalFields,
  buildBehSidecar,
  buildCompanionSidecar,
  buildSourceDatasetEntry,
  imageTechnicalFields,
  toFileDigest,
  videoTechnicalFields,
  type FileDigest,
  type ProvenanceInput,
} from "../../src/lib/provenance";

const digest: FileDigest = { md5: "1".repeat(32), sha256: "2".repeat(64), dandiEtag: `${"a".repeat(32)}-1` };

const base: ProvenanceInput = { description: null };

describe("videoTechnicalFields / imageTechnicalFields", () => {
  it("derives the recording's duration from fps and frame count", () => {
    expect(videoTechnicalFields(30, 640, 480, 90)).toEqual({
      RecordingDuration: 3,
      VideoFrameRate: 30,
      VideoFrameCount: 90,
      ImageWidth: 640,
      ImageHeight: 480,
    });
  });

  it("never divides by zero for an fps-less source", () => {
    expect(videoTechnicalFields(0, 640, 480, 90).RecordingDuration).toBe(0);
  });

  it("omits every optional technical field when none was given", () => {
    const fields = videoTechnicalFields(30, 640, 480, 90);
    expect(fields).not.toHaveProperty("VideoCodec");
    expect(fields).not.toHaveProperty("VideoCodecRFC6381");
    expect(fields).not.toHaveProperty("ImagePixelFormat");
    expect(fields).not.toHaveProperty("ImageBitDepth");
  });

  it("carries whichever of codec, its RFC 6381 string, pixel format and bit depth are given", () => {
    const fields = videoTechnicalFields(30, 640, 480, 90, {
      codec: "h264",
      codecRFC6381: "avc1.640028",
      pixelFormat: "yuv420p",
      bitDepth: 8,
    });
    expect(fields.VideoCodec).toBe("h264");
    expect(fields.VideoCodecRFC6381).toBe("avc1.640028");
    expect(fields.ImagePixelFormat).toBe("yuv420p");
    expect(fields.ImageBitDepth).toBe(8);
  });

  it("carries only width and height for a still image", () => {
    expect(imageTechnicalFields(640, 480)).toEqual({ ImageWidth: 640, ImageHeight: 480 });
  });
});

describe("audioTechnicalFields", () => {
  it("writes BEP047's audio keys for whatever the track answered for", () => {
    expect(audioTechnicalFields({ codec: "aac", codecRFC6381: "mp4a.40.2", sampleRate: 48000, channelCount: 2 })).toEqual({
      AudioCodec: "aac",
      AudioSampleRate: 48000,
      AudioChannelCount: 2,
      AudioCodecRFC6381: "mp4a.40.2",
    });
  });

  it("carries the bit depth uncompressed audio states in its own codec name", () => {
    expect(audioTechnicalFields({ codec: "pcm_s16le", bitDepth: 16 })).toEqual({ AudioCodec: "pcm_s16le", AudioBitDepth: 16 });
  });

  // Both mean "say nothing about sound": a silent file has no track, and a track this app could read
  // nothing off still declares itself through the file's own `_audiovideo` suffix.
  it("writes no keys at all for a silent file, or for a track that answered for nothing", () => {
    expect(audioTechnicalFields(null)).toEqual({});
    expect(audioTechnicalFields({})).toEqual({});
  });
});

describe("buildSourceDatasetEntry", () => {
  const API = "https://api-dandi.emberarchive.org/api";
  const source = { dandisetId: "000479", path: "sub-01/ses-02/beh/mice.mp4", blobId: "ca563ad5-7f29-4c90-8df5-a23a5446ea13" };

  it("names the dandiset the source came out of, the asset path within it, and its blob", () => {
    expect(buildSourceDatasetEntry(API, source)).toEqual({
      URL: `${API}/dandisets/000479`,
      Path: "sub-01/ses-02/beh/mice.mp4",
      BlobID: "ca563ad5-7f29-4c90-8df5-a23a5446ea13",
    });
  });

  it("omits the blob when the archive never named one (an embargoed asset, say)", () => {
    expect(buildSourceDatasetEntry(API, { ...source, blobId: null })).toEqual({
      URL: `${API}/dandisets/000479`,
      Path: "sub-01/ses-02/beh/mice.mp4",
    });
  });

  it("names nothing for a source that belongs to no dataset (a locally dropped file), or to one nobody named", () => {
    expect(buildSourceDatasetEntry(API, { ...source, dandisetId: null })).toBeNull();
    expect(buildSourceDatasetEntry(API, null)).toBeNull();
  });
});

describe("toFileDigest", () => {
  it("carries the three digests over, the archive's identifier under the name a sidecar gives it", () => {
    expect(toFileDigest({ etag: digest.dandiEtag, md5: digest.md5, sha256: digest.sha256 })).toEqual(digest);
  });
});

describe("buildBehSidecar", () => {
  const technical = videoTechnicalFields(30, 640, 480, 30);

  it("puts the description at the top level, alongside Checksum: no nested record, and no GeneratedBy (already in dataset_description.json)", () => {
    const sidecar = buildBehSidecar({ ...base, description: "Two mice groom each other here." }, technical, digest);
    expect(sidecar.Description).toBe("Two mice groom each other here.");
    expect(sidecar).not.toHaveProperty("GeneratedBy");
    expect(sidecar).not.toHaveProperty("clip-extractor");
  });

  it("trims a description, and treats a blank one as none at all", () => {
    expect(buildBehSidecar({ ...base, description: "  Lost the tail node here.\n" }, technical, digest).Description).toBe(
      "Lost the tail node here.",
    );
    expect(buildBehSidecar({ ...base, description: "   \n " }, technical, digest).Description).toBeNull();
    expect(buildBehSidecar(base, technical, digest).Description).toBeNull();
  });

  it("names this file's own SHA-256, MD5 and dandi-etag under Checksum, SPDX-shaped", () => {
    const sidecar = buildBehSidecar(base, technical, digest);
    expect(sidecar.Checksum).toEqual([
      { ChecksumAlgorithm: "spdx:checksumAlgorithm_sha256", ChecksumValue: digest.sha256 },
      { ChecksumAlgorithm: "spdx:checksumAlgorithm_md5", ChecksumValue: digest.md5 },
      { ChecksumAlgorithm: "dandi:dandi-etag", ChecksumValue: digest.dandiEtag },
    ]);
  });

  it("groups BEP047's own technical keys together, last", () => {
    const sidecar = buildBehSidecar(base, technical, digest);
    const keys = Object.keys(sidecar);
    const technicalKeys = Object.keys(technical);
    expect(keys.slice(-technicalKeys.length)).toEqual(technicalKeys);
  });
});

describe("buildCompanionSidecar", () => {
  it("names what it is and points back at its source: no GeneratedBy, plain copy or not (already in dataset_description.json)", () => {
    const sidecar = buildCompanionSidecar({
      description: "The untouched original.",
      technical: imageTechnicalFields(640, 480),
      sources: ["sourcedata/sub-1/beh/mice.mp4"],
      checksum: digest,
    });
    expect(sidecar).toEqual({
      Description: "The untouched original.",
      Sources: ["sourcedata/sub-1/beh/mice.mp4"],
      Checksum: [
        { ChecksumAlgorithm: "spdx:checksumAlgorithm_sha256", ChecksumValue: digest.sha256 },
        { ChecksumAlgorithm: "spdx:checksumAlgorithm_md5", ChecksumValue: digest.md5 },
        { ChecksumAlgorithm: "dandi:dandi-etag", ChecksumValue: digest.dandiEtag },
      ],
      ImageWidth: 640,
      ImageHeight: 480,
    });
  });

  it("carries no GeneratedBy even for something this tool actually rendered", () => {
    const sidecar = buildCompanionSidecar({
      description: "The pose overlay.",
      technical: imageTechnicalFields(640, 480),
      sources: ["derivatives/clip-extractor/sub-1/beh/sub-1_recording-1_video.mp4"],
      checksum: digest,
    });
    expect(sidecar).not.toHaveProperty("GeneratedBy");
  });

  it("omits Sources entirely for the untouched source video, which has no upstream to name", () => {
    const sidecar = buildCompanionSidecar({
      description: "The source video this selection was clipped from.",
      technical: imageTechnicalFields(640, 480),
      sources: [],
      checksum: digest,
    });
    expect(sidecar).not.toHaveProperty("Sources");
  });

  // What the copied-along source video's own sidecar looks like: the one file a delivery writes that
  // can carry sound, so the one whose sidecar has audio keys to write.
  it("writes the audio keys alongside the picture keys, for a source video that carries sound", () => {
    const sidecar = buildCompanionSidecar({
      description: "The source video this selection was clipped from.",
      technical: {
        ...videoTechnicalFields(30, 640, 480, 90),
        ...audioTechnicalFields({ codec: "aac", sampleRate: 44100, channelCount: 2 }),
      },
      sources: [],
      checksum: digest,
    });
    expect(Object.keys(sidecar)).toEqual([
      "Description",
      "Checksum",
      "RecordingDuration",
      "VideoFrameRate",
      "VideoFrameCount",
      "ImageWidth",
      "ImageHeight",
      "AudioCodec",
      "AudioSampleRate",
      "AudioChannelCount",
    ]);
  });

  it("writes the technical keys last, after what the file is and where it came from", () => {
    const sidecar = buildCompanionSidecar({
      description: "The pose overlay.",
      technical: imageTechnicalFields(640, 480),
      sources: ["derivatives/clip-extractor/sub-1/beh/sub-1_recording-1_image.png"],
      checksum: digest,
    });
    expect(Object.keys(sidecar)).toEqual(["Description", "Sources", "Checksum", "ImageWidth", "ImageHeight"]);
  });
});
