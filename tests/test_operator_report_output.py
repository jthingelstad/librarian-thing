"""The operator report holds readers' questions and answers. Its default
output stays inside the repo's ignored tmp/ folder: nothing on Otto writes to
the Desktop or Documents (iCloud is not the backup there)."""

from __future__ import annotations

import importlib.util
import subprocess
import sys
import unittest
from pathlib import Path
from unittest import mock

REPO = Path(__file__).resolve().parents[1]


def load_report():
    spec = importlib.util.spec_from_file_location(
        "operator_report", REPO / "apps" / "librarian" / "admin" / "operator_report.py"
    )
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


class DefaultOutputTest(unittest.TestCase):
    def test_the_default_is_under_the_ignored_tmp_folder(self):
        report = load_report()
        with mock.patch.object(sys, "argv", ["operator_report.py"]):
            output = Path(report.parse_args().output)
        self.assertEqual(output.parent, REPO / "tmp")
        for folder in ("Desktop", "Documents", "Mobile Documents"):
            self.assertNotIn(folder, output.parts)
        ignored = subprocess.run(["git", "check-ignore", "-q", str(output)], cwd=REPO, check=False)
        self.assertEqual(ignored.returncode, 0, f"{output} is not ignored by git")

    def test_an_output_named_on_the_command_line_is_kept(self):
        report = load_report()
        with mock.patch.object(sys, "argv", ["operator_report.py", "--output", "tmp/x.html"]):
            self.assertEqual(report.parse_args().output, "tmp/x.html")


if __name__ == "__main__":
    unittest.main()
