#!/usr/bin/env python3
"""Build a deterministic, allowlisted Agensi skill ZIP using the standard library.

Checks before writing the archive:
- SKILL.md frontmatter has a name and description.
- Every Markdown reference resolves to a file inside the skill directory.
- No external link appears in the skill files or in the buyer-facing listing
  copy (docs/agensi/listing.md, between the agensi-listing markers), because
  Agensi's submission rules prohibit external links in buyer-facing content.
- A short credential-marker denylist. This is defense in depth only: it is
  not a secret scan and cannot detect most credentials. Review the archive
  contents by hand before every submission.
"""
from hashlib import sha256
from pathlib import Path
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
SKILL = ROOT / "skills" / "wherewasi"
FILES = ("SKILL.md", "references/commands.md", "references/workflows.md", "references/troubleshooting.md")
OUT = ROOT / ".context" / "wherewasi-agensi.zip"
LISTING = ROOT / "docs" / "agensi" / "listing.md"
EXTERNAL_LINK = re.compile(r"https?://|www\.|\]\(|<a\s", re.IGNORECASE)
CREDENTIAL_MARKERS = (b"PRIVATE KEY", b"BEGIN OPENSSH")


def check_listing():
    text = LISTING.read_text()
    match = re.search(r"<!-- agensi-listing:start -->(.*?)<!-- agensi-listing:end -->", text, re.DOTALL)
    if not match:
        raise SystemExit("docs/agensi/listing.md is missing its agensi-listing markers")
    for line in match.group(1).splitlines():
        if EXTERNAL_LINK.search(line):
            raise SystemExit(f"link in buyer-facing Agensi listing copy: {line.strip()[:120]}")


def main():
    check_listing()
    contents = {name: (SKILL / name).read_bytes() for name in FILES}
    front = contents["SKILL.md"].decode().split("---", 2)
    if len(front) < 3 or not re.search(r"(?m)^name: .+", front[1]) or not re.search(r"(?m)^description: .+", front[1]):
        raise SystemExit("SKILL.md requires name and description frontmatter")
    for name, data in contents.items():
        for target in re.findall(r"\]\(([^)]+\.md)\)", data.decode()):
            resolved = (SKILL / name).parent.joinpath(target).resolve()
            if not resolved.is_relative_to(SKILL.resolve()) or not resolved.is_file():
                raise SystemExit(f"broken or unsafe reference: {name} -> {target}")
        if re.search(r"https?://|www\.", data.decode(), re.IGNORECASE):
            raise SystemExit(f"external link in skill file {name}")
        # Defense in depth only; this does not replace a manual review.
        if any(marker in data for marker in CREDENTIAL_MARKERS):
            raise SystemExit(f"possible credential in {name}")
    OUT.parent.mkdir(exist_ok=True)
    with ZipFile(OUT, "w", ZIP_DEFLATED) as archive:
        for name, data in contents.items():
            info = ZipInfo(name, (1980, 1, 1, 0, 0, 0))
            info.compress_type = ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            archive.writestr(info, data)
    with ZipFile(OUT) as archive:
        assert archive.namelist() == list(FILES)
        assert archive.testzip() is None
    print(OUT)
    print(f"sha256 {sha256(OUT.read_bytes()).hexdigest()}")
    print("Credential-marker checks are defense in depth, not a secret scan; review the archive by hand.")


if __name__ == "__main__":
    main()
