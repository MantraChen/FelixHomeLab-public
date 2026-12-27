#!/usr/bin/env python3
"""Create a Kuma build context from the pinned source and verified assets."""

import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess

repo = Path(__file__).resolve().parent.parent
kuma = json.loads((repo / "versions.json").read_text())["kuma"]

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--runtime", type=Path, required=True, help="X99 HomeLab runtime directory")
parser.add_argument("--output", type=Path, required=True, help="A new build context directory")
args = parser.parse_args()

source = args.runtime / kuma["runtimeDirectory"]
dist = args.runtime / f"kuma-{kuma['version']}-dist.tar.gz"
head = subprocess.check_output(["git", "-C", str(source), "rev-parse", "HEAD"], text=True).strip()
if head != kuma["commit"]:
    raise SystemExit("Kuma source commit does not match versions.json")
with dist.open("rb") as stream:
    if hashlib.file_digest(stream, "sha256").hexdigest() != kuma["distSha256"]:
        raise SystemExit("Kuma frontend archive does not match versions.json")

with_profile = repo / kuma["dependencyProfile"]
args.output.mkdir(mode=0o700, exist_ok=False)
with (args.output / "source.tar").open("xb") as archive:
    subprocess.run(["git", "-C", str(source), "archive", head], stdout=archive, check=True)
shutil.copyfile(dist, args.output / "dist.tar.gz")
for name in ("package.json", "package-lock.json"):
    shutil.copyfile(with_profile / name, args.output / name)
shutil.copyfile(repo / "infra/kuma/Containerfile", args.output / "Containerfile")
print(f"Verified Kuma {kuma['version']} ({head}) build context prepared")
