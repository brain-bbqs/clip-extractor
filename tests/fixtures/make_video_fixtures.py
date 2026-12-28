"""Regenerates the video fixtures next to this script.

    python tests/fixtures/make_video_fixtures.py

Needs an `ffmpeg` on the path, 6.0 or later for `-display_rotation` and built with libvpx-vp9 and
libx265. The integration specs synthesize their videos in the page wherever they can; these are what a
browser cannot be asked to record, most of them the way a phone stores what it films:

- `portrait.mp4`: landscape frames with an instruction to turn them a quarter turn clockwise, at an
  uneven frame rate. The frames are blue with a red block in the top left corner, so a player that
  follows the instruction shows a tall picture with the block in the top *right* corner. VP9 rather
  than a phone's own codec, because every build of Chromium can decode it.
- `late.mp4`: the same frames at a steady rate, except that one starts a thousandth of a second after
  it is due, as happens when a file's clock rounds it. The app goes by the rate in such a file.
- `mirrored.mp4`, `flipped.mp4` and `selfie.mp4`: frames that make the same picture as `portrait.mp4`
  once they are turned and then mirrored, flipped top to bottom, or mirrored left to right. A player
  that leaves any of it out shows the block in another corner.
- `tall_pixels.mp4`, `resized.mp4` and `two_tracks.mp4`: that picture stored in ways no phone is known
  to: at a quarter of its height, with pixels four times as tall as they are wide; at twice its size
  from the third frame on; and as the second of two tracks but the one to show, the first having the
  block in the bottom right corner.
- `counted.mp4`: grays 20 levels apart, the first at 40, that change size where `resized.mp4` does.
- `hevc.mov`: 10-bit HEVC, which iPhones record by default and Chromium on Linux cannot decode.
"""

import subprocess
from pathlib import Path

FRAMES = 10
WIDTH, HEIGHT = 128, 72
SOURCE = f"color=c=0x2040c0:s={WIDTH}x{HEIGHT}:r=10,drawbox=x=0:y=0:w=32:h=24:color=0xe02020:t=fill"
# Frames land up to three hundredths of a second off an even tenth, as a phone's do.
UNEVEN = "settb=1/1000,setpts=N*100+mod(N*17\\,4)*10"
# Frame 3 is the late one: the app checks the rate against a few of the others, frame 2 among them.
LATE = "settb=1/1000,setpts=N*100+eq(N\\,3)"


def ffmpeg(*args: str) -> None:
    """Runs ffmpeg with `args`, the output path last. `+bitexact` keeps its version out of the file, and
    only does so as an option of the output."""
    *options, output = args
    subprocess.run(["ffmpeg", "-v", "error", "-y", *options, "-fflags", "+bitexact", output], check=True)


def write_oriented(path: Path, picture: str, *request: str, timing: str = UNEVEN) -> None:
    """The frames are encoded first and the `request` to turn or flip them added by copying them, since
    ffmpeg does as it is asked itself when it re-encodes a file that carries one."""
    unrotated = path.with_suffix(".tmp.mp4")
    ffmpeg(
        *("-f", "lavfi", "-i", f"{picture},format=yuv420p,{timing}", "-frames:v", str(FRAMES)),
        *("-fps_mode", "vfr", "-enc_time_base", "1/1000", "-video_track_timescale", "1000"),
        *("-c:v", "libvpx-vp9", "-crf", "20", "-b:v", "0", "-flags:v", "+bitexact", str(unrotated)),
    )
    ffmpeg(*request, "-i", str(unrotated), "-c", "copy", "-movflags", "+faststart", str(path))
    unrotated.unlink()


def write_resized(path: Path, *pictures: str) -> None:
    """Two recordings of different sizes put one after the other, which the file states the first size of."""
    parts = [
        (path.with_suffix(f".{i}.tmp.mp4"), picture, frames, size)
        for i, (picture, frames, size) in enumerate(zip(pictures, (2, 8), ("72:128", "144:256"), strict=True))
    ]
    for part, picture, frames, size in parts:
        ffmpeg(
            *("-f", "lavfi", "-i", f"{picture},scale={size}:flags=neighbor,format=yuv420p", "-frames:v", str(frames)),
            *("-video_track_timescale", "1000", "-c:v", "libvpx-vp9", "-crf", "20", "-b:v", "0", "-flags:v", "+bitexact", str(part)),
        )
    listing = path.with_suffix(".tmp.txt")
    listing.write_text("".join(f"file '{part.name}'\n" for part, *_ in parts))
    ffmpeg("-f", "concat", "-i", str(listing), "-c", "copy", "-movflags", "+faststart", str(path))
    for made in [listing, *(part for part, *_ in parts)]:
        made.unlink()


def write_two_tracks(path: Path, other: str, main: str) -> None:
    ffmpeg(
        *("-f", "lavfi", "-i", f"{other},format=yuv420p", "-f", "lavfi", "-i", f"{main},format=yuv420p"),
        *("-map", "0:v", "-map", "1:v", "-frames:v", str(FRAMES), "-disposition:v:0", "0", "-disposition:v:1", "default"),
        *("-c:v", "libvpx-vp9", "-crf", "20", "-b:v", "0", "-flags:v", "+bitexact", "-movflags", "+faststart", str(path)),
    )


def write_hevc(path: Path) -> None:
    ffmpeg(
        *("-f", "lavfi", "-i", SOURCE, "-frames:v", str(FRAMES), "-pix_fmt", "yuv420p10le"),
        *("-c:v", "libx265", "-tag:v", "hvc1", "-x265-params", "info=0:log-level=none"),
        *("-movflags", "+faststart", str(path)),
    )


if __name__ == "__main__":
    here = Path(__file__).parent
    # All are opened by tests/integration/phoneVideo.spec.ts.
    write_oriented(here / "portrait.mp4", SOURCE, "-display_rotation:v:0", "-90")
    write_oriented(here / "late.mp4", SOURCE, "-display_rotation:v:0", "-90", timing=LATE)
    write_oriented(here / "mirrored.mp4", f"{SOURCE},vflip", "-display_rotation:v:0", "-90", "-display_hflip:v:0")
    write_oriented(here / "flipped.mp4", f"{SOURCE},transpose=clock,vflip", "-display_vflip:v:0")
    write_oriented(here / "selfie.mp4", f"{SOURCE},transpose=clock,hflip", "-display_hflip:v:0")
    write_oriented(here / "tall_pixels.mp4", f"{SOURCE},transpose=clock,scale=72:32:flags=neighbor,setsar=1/4")
    write_resized(here / "resized.mp4", *[f"{SOURCE},transpose=clock"] * 2)
    # In RGB, so that the levels are the ones the player shows.
    grays = "color=c=black:s=72x128:r=10,format=gbrp,geq=r='{0}':g='{0}':b='{0}'"
    write_resized(here / "counted.mp4", grays.format("40+20*N"), grays.format("80+20*N"))
    write_two_tracks(here / "two_tracks.mp4", f"{SOURCE},transpose=clock,vflip", f"{SOURCE},transpose=clock")
    write_hevc(here / "hevc.mov")
    print(f"wrote fixtures to {here}")
