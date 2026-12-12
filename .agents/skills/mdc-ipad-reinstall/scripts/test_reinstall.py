import unittest
from unittest.mock import patch
import reinstall as r


class RefreshTests(unittest.TestCase):
    def setUp(self):
        self.ipad = dict(connectionProperties=dict(transportType="wired", pairingState="paired"),
                         hardwareProperties=dict(marketingName="iPad (7th generation)"),
                         deviceProperties=dict(developerModeStatus="enabled"))
        self.report = dict(build="3", ready=True, recording=False, saving=False, session="ready",
                           connected=True, queued=1, drafts=2, updatedAt=120)
        self.runs = [dict(workflowName=n, event="push", conclusion="success")
                     for n in ("Quality", "Android checks", "iPad checks")]

    def test_device(self):
        sim = dict(self.ipad, connectionProperties=dict(transportType="sameMachine"))
        self.assertEqual(self.ipad, r.choose([sim, self.ipad]))
        for options in ([], [sim], [self.ipad, self.ipad], [dict(self.ipad, deviceProperties={})]):
            with self.assertRaises(RuntimeError):
                r.choose(options)

    def test_report(self):
        self.assertTrue(r.safe(self.report, 3, 119))
        for key in self.report:
            changed = self.report.copy()
            del changed[key]
            self.assertFalse(r.safe(changed, 3, 119))
        for override in (dict(ready=False), dict(recording=True), dict(saving=True), dict(build="2"),
                         dict(drafts=-1), dict(queued=True), dict(updatedAt=100)):
            self.assertFalse(r.safe(dict(self.report, **override), 3, 119))

    def test_ci(self):
        self.assertTrue(r.green(self.runs))
        self.assertFalse(r.green(self.runs[1:]))
        self.assertFalse(r.green([dict(self.runs[0], conclusion="failure")] + self.runs))
        self.assertFalse(r.green([dict(row, event="pull_request") for row in self.runs]))

    @patch.object(r, "github")
    @patch.object(r, "compatible", return_value=False)
    def test_no_workspace(self, _, github):
        self.assertEqual(r.select({"accepted":"abc"}, "."), "abc")
        with self.assertRaises(RuntimeError):
            r.select({}, ".")
        github.side_effect = RuntimeError("offline")
        self.assertEqual(r.select({"accepted":"abc"}, "."), "abc")

    @patch.object(r, "run", return_value=b"newest\nolder\naccepted\n")
    @patch.object(r, "compatible", return_value=True)
    @patch.object(r, "github")
    def test_newest_green(self, github, *_):
        github.side_effect = [None, [], self.runs]
        self.assertEqual(r.select({"accepted":"accepted"}, "."), "older")

    def test_no_downgrade(self):
        with self.assertRaisesRegex(RuntimeError, "Do not replace"):
            r.refresh(dict(legacySource="a"*40, legacyBuild=2, issued=3), ".", {},
                      {"bundleVersion":"3"}, "a"*40, False)

    @patch.object(r, "save")
    @patch.object(r, "compatible", return_value=True)
    def test_pending_requires_original_counts_and_real_sync(self, _, save):
        state = dict(before=self.report, issued=3, pending="abc", started=119)
        result = dict(self.report, synced=True, writesEnabled=True)
        for override in (dict(session="signedOut"), dict(synced=False), dict(writesEnabled=False),
                         dict(queued=0), dict(drafts=0), dict(updatedAt=118)):
            with self.assertRaises(RuntimeError):
                r.accept(state, dict(result, **override))
            self.assertEqual(state["pending"], "abc")
        save.assert_not_called()
        r.accept(state, dict(result, queued=0, delivered=1))
        self.assertEqual(state["accepted"], "abc")
