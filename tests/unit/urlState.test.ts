import { beforeEach, describe, expect, it } from "vitest";
import { EMPTY_URL_STATE, readUrlState, stashUrlState, takeStashedUrlState, writeUrlState, type UrlState } from "../../src/lib/urlState";

const VIDEO = "https://videos.test/clip.mp4";

/** A session with everything a link can carry, so a test only has to name what it is about. */
function session(overrides: Partial<UrlState> = {}): UrlState {
  return { ...EMPTY_URL_STATE, url: VIDEO, inF: 10, outF: 40, frame: 25, description: "a bout", ...overrides };
}

describe("readUrlState", () => {
  it("reads the whole session out of the query string", () => {
    const state = readUrlState("?url=https%3A%2F%2Fvideos.test%2Fclip.mp4&mode=frame&in=10&out=40&frame=25&description=a%20bout");
    expect(state).toEqual({
      url: VIDEO,
      dandiset: null,
      pose: null,
      mode: "frame",
      inF: 10,
      outF: 40,
      frame: 25,
      overlay: true,
      description: "a bout",
    });
  });

  it("reads nothing out of an empty address", () => {
    expect(readUrlState("")).toEqual(EMPTY_URL_STATE);
  });

  it("takes ?slp= as the older spelling of ?pose=, and prefers ?pose= when both are given", () => {
    expect(readUrlState("?slp=https://poses.test/labels.slp").pose).toBe("https://poses.test/labels.slp");
    expect(readUrlState("?pose=https://poses.test/new.slp&slp=https://poses.test/old.slp").pose).toBe("https://poses.test/new.slp");
  });

  it("defaults to the snippet selector, which is the one the player opens in", () => {
    expect(readUrlState("?url=x").mode).toBe("video");
    expect(readUrlState("?url=x&mode=nonsense").mode).toBe("video");
    expect(readUrlState("?url=x&mode=frame").mode).toBe("frame");
  });

  it("takes a dandiset only when it is shaped like one, since it goes into a request", () => {
    expect(readUrlState("?url=x&dandiset=000475").dandiset).toBe("000475");
    for (const bad of ["475", "../users", "000475/", ""])
      expect(readUrlState(`?url=x&dandiset=${encodeURIComponent(bad)}`).dandiset).toBeNull();
  });

  it("ignores a frame index that is not a frame index", () => {
    expect(readUrlState("?in=-4&out=twelve&frame=1.5").inF).toBe(null);
    expect(readUrlState("?in=-4&out=twelve&frame=1.5").outF).toBe(null);
    expect(readUrlState("?in=-4&out=twelve&frame=1.5").frame).toBe(null);
  });

  it("draws the overlay unless the link says not to, which is what the switch does untouched", () => {
    expect(readUrlState("?url=x").overlay).toBe(true);
    expect(readUrlState("?url=x&overlay=1").overlay).toBe(true);
    expect(readUrlState("?url=x&overlay=0").overlay).toBe(false);
  });

  it("keeps a description's own whitespace, which is the note somebody typed", () => {
    expect(readUrlState("?description=first%20line%0A%0Alast%20line").description).toBe("first line\n\nlast line");
  });
});

describe("writeUrlState", () => {
  it("writes the whole session, and reads back what it wrote", () => {
    const before = session({ dandiset: "000475", pose: "https://poses.test/labels.slp", mode: "frame" });
    expect(readUrlState(writeUrlState("", before))).toEqual(before);
  });

  it("leaves the address empty while nothing remote is loaded, marks and description included", () => {
    expect(writeUrlState("", session({ url: null }))).toBe("");
  });

  it("takes down a previous session's params rather than leaving a stale address behind", () => {
    expect(writeUrlState("?url=https://videos.test/old.mp4&in=1&out=2&slp=https://poses.test/old.slp", EMPTY_URL_STATE)).toBe("");
  });

  it("leaves params it does not own exactly where they were", () => {
    expect(
      writeUrlState("?code=abc&url=https://videos.test/old.mp4", session({ inF: null, outF: null, frame: null, description: "" })),
    ).toBe(`?code=abc&url=${encodeURIComponent(VIDEO)}`);
  });

  it("carries frame 0, which is no longer where a video opens", () => {
    expect(readUrlState(writeUrlState("", session({ frame: 0 }))).frame).toBe(0);
    expect(readUrlState(writeUrlState("", session({ frame: 0, mode: "frame" }))).frame).toBe(0);
  });

  it("says nothing about the snippet selector, which is the default the player is already on", () => {
    expect(writeUrlState("", session({ mode: "video" })).includes("mode=")).toBe(false);
  });

  it("says nothing about an overlay that is drawn, which is the switch as the player opens it", () => {
    expect(writeUrlState("", session({ overlay: true })).includes("overlay=")).toBe(false);
    expect(readUrlState(writeUrlState("", session({ overlay: false }))).overlay).toBe(false);
  });

  it("carries a switched-off overlay beside a video with no pose file of its own, since the pose may be sent by hand", () => {
    expect(writeUrlState("", session({ pose: null, overlay: false })).includes("overlay=0")).toBe(true);
  });

  it("does not repeat itself when the same session is written twice", () => {
    const once = writeUrlState("", session());
    expect(writeUrlState(once, session())).toBe(once);
  });

  it("keeps a carried-through bare flag bare, rather than respelling it with an `=`", () => {
    expect(writeUrlState("?test&mock_video", EMPTY_URL_STATE)).toBe("?test&mock_video");
    expect(writeUrlState("?debug", session({ inF: null, outF: null, frame: null, description: "" }))).toBe(
      `?debug&url=${encodeURIComponent(VIDEO)}`,
    );
  });
});

describe("the session held across signing in", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it("hands the held address back once, and only once", () => {
    stashUrlState("?url=https://videos.test/clip.mp4");
    expect(takeStashedUrlState()).toBe("?url=https://videos.test/clip.mp4");
    expect(takeStashedUrlState()).toBe(null);
  });

  it("holds nothing for a page that had nothing in its address", () => {
    stashUrlState("?url=https://videos.test/clip.mp4");
    stashUrlState("");
    expect(takeStashedUrlState()).toBe(null);
  });
});
