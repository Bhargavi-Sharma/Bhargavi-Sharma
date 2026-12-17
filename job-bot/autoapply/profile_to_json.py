"""One-off conversion: config/profile.yaml -> data/profile.json, so the
Node/Playwright auto-apply script can read it without adding a JS YAML
dependency. Re-run after editing profile.yaml.
"""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from src.config import load_profile  # noqa: E402

OUT = Path(__file__).resolve().parent.parent / "data" / "profile.json"


def main() -> int:
    profile = load_profile()
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(profile, indent=2), encoding="utf-8")
    print(f"Wrote {OUT}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
