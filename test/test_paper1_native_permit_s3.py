"""Hash-bound optional S3 validator dependency; no permit is consumed."""
import hashlib
from pathlib import Path
import unittest
from unittest.mock import patch

import test_paper1_native_permit as fixtures

M = fixtures.M
S3 = 'scripts/paper1/preparation_policy_s3.py'


class OptionalS3PermitTests(unittest.TestCase):
    setUp = fixtures.NativePermitTests.setUp
    write = fixtures.NativePermitTests.write
    admit = fixtures.NativePermitTests.admit
    files = fixtures.NativePermitTests.files
    assert_rejected_without_write = fixtures.NativePermitTests.assert_rejected_without_write

    def bind_s3(self):
        target = self.root / S3
        target.write_text("REVISION = 'p1-native-preparation-s3'\nBOUND_MARKER = 'verified-bytes'\n")
        validator = self.root / 'scripts/paper1/batch_limits.py'
        with validator.open('a') as stream:
            stream.write("\n_base_validate = validate_authorization\n"
                "def validate_authorization(value):\n"
                "    result = _base_validate(value)\n"
                "    assert _VERIFIED_PREPARATION_POLICY_S3['BOUND_MARKER'] == 'verified-bytes'\n"
                "    return result\n")
        self.permit['runtime_sha256'] = M.runtime_manifest(self.root)
        self.permit['runtime_sha256'][S3] = hashlib.sha256(target.read_bytes()).hexdigest()
        self.write()
        return target

    def test_explicit_hash_bound_s3_member_is_admitted_and_drift_is_rejected(self):
        target = self.bind_s3()
        before = self.files()
        try:
            result = self.admit()
        except M.PermitError as error:
            self.fail('explicit hash-bound S3 validator is not supported: ' + str(error))
        self.assertEqual(result['attempt_id'], 'native-01')
        self.assertEqual(before, self.files())
        self.assertEqual(M.runtime_manifest(self.root, preparation_revision='p1-native-preparation-s3'),
                         self.permit['runtime_sha256'])
        target.write_text('raise RuntimeError("unverified replacement")\n')
        self.assert_rejected_without_write('runtime_hash_mismatch')

    def test_old_manifest_cannot_trigger_unverified_s3_fallback(self):
        marker = self.base / 'unexpected-policy-execution'
        target = self.root / S3
        target.write_text('from pathlib import Path\nPath(' + repr(str(marker)) + ').write_text("bad")\n')
        validator = self.root / 'scripts/paper1/batch_limits.py'
        with validator.open('a') as stream:
            stream.write("\n_base_validate = validate_authorization\n"
                "def validate_authorization(value):\n"
                "    result = _base_validate(value)\n"
                "    assert '_VERIFIED_PREPARATION_POLICY_S3' in globals()\n"
                "    assert _VERIFIED_PREPARATION_POLICY_S3 is None\n"
                "    try:\n"
                "        preparation_policy3()\n"
                "    except LimitError as error:\n"
                "        assert str(error) == 's3_execution_policy_binding_required'\n"
                "    else:\n"
                "        raise AssertionError('unbound S3 module must not load')\n"
                "    return result\n")
        self.permit['runtime_sha256'] = M.runtime_manifest(self.root)
        self.write()
        self.assertNotIn(S3, self.permit['runtime_sha256'])
        try:
            self.admit()
        except M.PermitError as error:
            self.fail('verified legacy validator lacks a fail-closed S3 binding: ' + str(error))
        self.assertFalse(marker.exists())

    def test_s3_validator_executes_verified_bytes_after_path_replacement(self):
        target = self.bind_s3()
        original = M._regular_bytes
        observed = []
        def read(path):
            raw = original(path)
            if Path(path) == target:
                observed.append(True)
                target.write_text('raise RuntimeError("changed path must never execute")\n')
            return raw
        with patch.object(M, '_regular_bytes', side_effect=read):
            try:
                result = self.admit()
            except M.PermitError as error:
                self.fail('verified S3 bytes were not safely injected: ' + str(error))
        self.assertEqual(result['attempt_id'], 'native-01')
        self.assertEqual(observed, [True])


if __name__ == '__main__':
    unittest.main()
