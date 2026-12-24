#!/usr/bin/env python3
"""Pack each live corpus for a fast cold start.

A corpus is JSON with every search vector written as decimal text, and most
of a cold container's 17 to 23 seconds went to reading that text (measured
2026-12-24). A pack holds the same corpus as one object: its JSON without the
vectors, gzipped, then the vectors as raw little-endian float32, the type the
embedding model answers in. The Lambda (shared/corpus-pack.mts) reads the pack
when it was made from the corpus version now live, and the corpus JSON
otherwise, so the JSON stays exactly as it was: the rollback revision, the
embedding cache and the corpus gate all read it.

Runs after the corpus uploads and before the Lambda deploy. A pack that
already matches its corpus is left alone, so a code-only deploy costs a few
HEAD requests.
"""

from __future__ import annotations

import argparse
import array
import gzip
import json
import math
import os
import struct
import sys

import boto3
from botocore.exceptions import ClientError
from dotenv import load_dotenv

MAGIC = b"WTPACK01"
CORPUS_PREFIX = "artifacts/"
PACK_PREFIX = "artifacts/packs/"
CORPORA = (
    "corpus.json",
    "blog_corpus.json",
    "podcast_corpus.json",
    "reference_corpus.json",
    "links_corpus.json",
)
SOURCE_VERSION = "source-version-id"


def pack_key(name: str) -> str:
    return f"{PACK_PREFIX}{name.removesuffix('.json')}.pack"


def pack_corpus(raw: bytes, source_version_id: str) -> bytes:
    """The pack of one corpus file (plain or gzipped JSON)."""
    corpus = json.loads(gzip.decompress(raw) if raw[:2] == b"\x1f\x8b" else raw)
    chunks = corpus["chunks"]
    if not chunks:
        raise ValueError("corpus has no chunks")
    dimensions = len(chunks[0].get("embedding") or ())
    vectors = array.array("f")
    if vectors.itemsize != 4:
        raise RuntimeError("this platform's float is not 32 bits")
    for index, chunk in enumerate(chunks):
        embedding = chunk.pop("embedding", None) or ()
        if not dimensions or len(embedding) != dimensions:
            raise ValueError(
                f"chunk {index} has {len(embedding)} dimensions, expected {dimensions or 'some'}"
            )
        if not all(map(math.isfinite, embedding)):
            raise ValueError(f"chunk {index} has a vector value that is not finite")
        vectors.extend(embedding)
    if sys.byteorder != "little":
        vectors.byteswap()
    text = gzip.compress(
        json.dumps(corpus, ensure_ascii=False, separators=(",", ":")).encode(), 6, mtime=0
    )
    header = json.dumps(
        {
            "source_version_id": source_version_id,
            "chunks": len(chunks),
            "dimensions": dimensions,
            "json_bytes": len(text),
        },
        separators=(",", ":"),
    ).encode()
    # Spaces, so the vectors start on a 4-byte boundary and the Lambda can use
    # them where they were downloaded instead of copying them.
    header += b" " * (-(len(MAGIC) + 4 + len(header) + len(text)) % 4)
    return b"".join((MAGIC, struct.pack("<I", len(header)), header, text, vectors.tobytes()))


def packed_version(s3, bucket: str, key: str) -> str | None:
    """The corpus version the live pack was made from; None without a pack."""
    try:
        return s3.head_object(Bucket=bucket, Key=key)["Metadata"].get(SOURCE_VERSION)
    except ClientError as error:
        if error.response.get("Error", {}).get("Code") in {"404", "NoSuchKey", "NotFound"}:
            return None
        raise


def refresh_pack(s3, bucket: str, name: str, force: bool = False) -> bool:
    """Bring one corpus's pack up to date; True when it was written, False
    when it was current or the corpus cannot be packed."""
    source_key, key = CORPUS_PREFIX + name, pack_key(name)
    live = s3.head_object(Bucket=bucket, Key=source_key)["VersionId"]
    if not force and packed_version(s3, bucket, key) == live:
        print(f"{key}: current")
        return False
    # The version read is the version stamped, whatever is uploaded meanwhile.
    source = s3.get_object(Bucket=bucket, Key=source_key)
    version = source["VersionId"]
    try:
        body = pack_corpus(source["Body"].read(), version)
    except ValueError as error:
        # An empty corpus (no Linking Things snapshot) or one with a chunk
        # that has no vector is still served, from its JSON. An older pack
        # left behind names another version, so the Lambda never reads it.
        print(f"::warning::{source_key} is not packed and loads as JSON: {error}")
        return False
    s3.put_object(
        Bucket=bucket,
        Key=key,
        Body=body,
        ContentType="application/octet-stream",
        Metadata={SOURCE_VERSION: version},
    )
    print(f"{key}: {len(body) / 1e6:.1f} MB from {source_key} version {version}")
    return True


def main() -> int:
    load_dotenv()
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--bucket", default=os.environ.get("LIBRARIAN_BUCKET") or "weekly-thing-librarian"
    )
    parser.add_argument("--force", action="store_true", help="Rewrite packs that are current too")
    args = parser.parse_args()
    s3 = boto3.client("s3")
    for name in CORPORA:
        refresh_pack(s3, args.bucket, name, args.force)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
