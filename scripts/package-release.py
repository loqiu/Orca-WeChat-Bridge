"""Build the local-folder installation ZIP from the prepared repository root."""
import hashlib
import json
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PLUGIN_FILES = (
    "binding.mjs", "delivery.mjs", "ilink.mjs", "orca-plugin.json", "orca.mjs",
    "panel.html", "panel.js", "worker.mjs", "worker.test.ts", "LICENSE", "LICENSES/qrcode-generator.txt",
)


def main():
    manifest = json.loads((ROOT / "orca-plugin.json").read_text(encoding="utf-8"))
    files = {"README.md": ROOT / "README.md"}
    for name in PLUGIN_FILES:
        files[f"{manifest['id']}/{name}"] = ROOT / name

    directory = ROOT / "release"
    directory.mkdir(exist_ok=True)
    dest = directory / f"WeChat-Bridge-{manifest['version']}.zip"
    with zipfile.ZipFile(dest, "w") as archive:
        for name, source in sorted(files.items()):
            info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            archive.writestr(info, source.read_bytes(), compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
    digest = hashlib.sha256(dest.read_bytes()).hexdigest()
    dest.with_suffix(".zip.sha256").write_bytes(f"{digest}  {dest.name}\n".encode("ascii"))
    print(f"{dest.name}  {digest}")


if __name__ == "__main__":
    main()
