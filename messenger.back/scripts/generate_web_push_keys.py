"""Generate a VAPID pair once, writing exclusively to a new file outside the repository."""

import argparse
import os
from pathlib import Path

from src.infra.notifications.config import generate_keys


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path)
    target = parser.parse_args().destination.resolve()
    if target.is_relative_to(Path(__file__).resolve().parents[2]):
        parser.error("Choose a private location outside the repository.")
    public, private = generate_keys()
    descriptor = os.open(target, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(descriptor, "w", encoding="ascii") as output:
        output.write(f"WEB_PUSH_PUBLIC_KEY={public}\nWEB_PUSH_PRIVATE_KEY={private}\n")


if __name__ == "__main__":
    main()
