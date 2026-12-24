"""The corpus packs: what is written, when, and that the Lambda reads it back."""

import gzip
import io
import json
import shutil
import subprocess
from pathlib import Path

import pytest
from botocore.exceptions import ClientError

from pipeline.deploy import pack_corpora

REPO = Path(__file__).resolve().parents[1]
CORPUS = {
    "version": 3,
    "embedding_dimensions": 3,
    "chunks": [
        {"id": "a", "embedding": [0.037967294, -0.08180582, 0], "text": "Jamie’s 🦉 “archive”"},
        {"id": "b", "embedding": [1, -0.000911264, 0.5], "text": "two"},
    ],
    "topics": [],
}


class FakeS3:
    def __init__(self, objects):
        self.objects = objects
        self.puts = []

    def head_object(self, Bucket, Key):
        if Key not in self.objects:
            raise ClientError({"Error": {"Code": "404"}}, "HeadObject")
        return {**self.objects[Key], "Body": None}

    def get_object(self, Bucket, Key):
        return {**self.objects[Key], "Body": io.BytesIO(self.objects[Key]["Body"])}

    def put_object(self, **kwargs):
        self.puts.append(kwargs)
        self.objects[kwargs["Key"]] = {"VersionId": "p", **kwargs}


def live(version="v1"):
    body = gzip.compress(json.dumps(CORPUS).encode())
    return FakeS3({"artifacts/corpus.json": {"VersionId": version, "Metadata": {}, "Body": body}})


def test_a_pack_is_written_once_per_corpus_version():
    s3 = live()
    assert pack_corpora.refresh_pack(s3, "bucket", "corpus.json")
    assert not pack_corpora.refresh_pack(s3, "bucket", "corpus.json")
    s3.objects["artifacts/corpus.json"]["VersionId"] = "v2"
    assert pack_corpora.refresh_pack(s3, "bucket", "corpus.json")
    assert [put["Metadata"]["source-version-id"] for put in s3.puts] == ["v1", "v2"]
    assert {put["Key"] for put in s3.puts} == {"artifacts/packs/corpus.pack"}


@pytest.mark.parametrize("vector", [[1.0], None, [1.0, float("nan"), 0.0]])
def test_a_corpus_with_a_bad_vector_is_refused(vector):
    corpus = {"chunks": [CORPUS["chunks"][0], {"id": "b", "embedding": vector}]}
    with pytest.raises(ValueError, match="chunk 1"):
        pack_corpora.pack_corpus(json.dumps(corpus).encode(), "v1")


@pytest.mark.parametrize("version", ["v1", "v12", "v123", "v1234"])
def test_the_vectors_start_on_a_float_boundary(version):
    pack = pack_corpora.pack_corpus(json.dumps(CORPUS).encode(), version)
    assert (len(pack) - 2 * 3 * 4) % 4 == 0


@pytest.mark.parametrize("chunks", [[], [{"id": "a", "text": "no vector"}]])
def test_a_corpus_that_cannot_be_packed_never_stops_a_deploy(chunks, capsys):
    s3 = live()
    s3.objects["artifacts/corpus.json"]["Body"] = json.dumps({"chunks": chunks}).encode()
    assert not pack_corpora.refresh_pack(s3, "bucket", "corpus.json")
    assert not s3.puts
    assert "loads as JSON" in capsys.readouterr().out


def test_an_access_error_is_not_read_as_a_missing_pack():
    class Denied(FakeS3):
        def head_object(self, Bucket, Key):
            raise ClientError({"Error": {"Code": "403"}}, "HeadObject")

    with pytest.raises(ClientError):
        pack_corpora.packed_version(Denied({}), "bucket", "artifacts/packs/corpus.pack")


def test_the_lambda_reads_what_this_writes(tmp_path):
    reader = REPO / "apps/librarian/lambda/dist/shared/corpus-pack.mjs"
    if not shutil.which("node") or not reader.exists():
        pytest.skip("needs node and a built Lambda")
    path = tmp_path / "corpus.pack"
    path.write_bytes(pack_corpora.pack_corpus(json.dumps(CORPUS).encode(), "v1"))
    script = (
        "import {readFileSync} from 'node:fs';"
        f"const {{readCorpusPack}} = await import({json.dumps(reader.as_uri())});"
        f"const c = readCorpusPack(readFileSync({json.dumps(str(path))}), 'v1');"
        "for (const k of c.chunks) k.embedding = Array.from(k.embedding);"
        "console.log(JSON.stringify(c));"
    )
    out = json.loads(
        subprocess.check_output(["node", "--input-type=module", "-e", script], text=True)
    )
    for got, want in zip(out["chunks"], CORPUS["chunks"], strict=True):
        assert got.pop("embedding") == pytest.approx(want["embedding"], abs=1e-8)
        assert got == {key: value for key, value in want.items() if key != "embedding"}
    assert {**out, "chunks": 0} == {**CORPUS, "chunks": 0}
