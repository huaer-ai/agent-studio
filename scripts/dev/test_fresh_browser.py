"""Guardrail regressions ONLY. These tests are not live model/CLI evidence.

They cover the pure stdlib logic of the fresh-instance browser acceptance:
ledger correlation by Request object, endpoint-authorization (offline fixture
seam) validation, ready.json/credential/transport contract checks, live model
route schema, proxy allowlist decisions and path bounds. No browser is started.
"""
import ast
import base64
import hashlib
import importlib.util
import json
import os
import re
import secrets
import shlex
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

FILE = Path(__file__).resolve().with_name('fresh-browser.py')
spec = importlib.util.spec_from_file_location('fresh_browser', FILE)
probe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(probe)


class Request:
    def __init__(self, url='http://127.0.0.1:4123/api/skills/list', body=None, method='POST'):
        self.url = url
        self.method = method
        self.post_data_json = body


def rpc_request(request_id='request-1', method='skills/list', url=None):
    return Request(url=url or 'http://127.0.0.1:4123/agent-studio-rpc/' + method,
                   body={'type': 'client-request', 'rpcId': request_id, 'method': method})


class OriginTests(unittest.TestCase):
    def test_exact_origin_not_prefix_or_host_wildcard(self):
        self.assertEqual(probe.origin_of('wss://Example.org:443/api/$stream'), 'https://example.org')
        self.assertNotEqual(probe.origin_of('https://example.org.evil.test/x'), 'https://example.org')
        self.assertNotEqual(probe.origin_of('http://127.0.0.1:4124'), 'http://127.0.0.1:4123')
        for value in ['http://user:pass@example.org/', 'file:///tmp/x', 'javascript:alert(1)']:
            with self.assertRaises((AssertionError, ValueError)):
                probe.origin_of(value)
        with self.assertRaisesRegex(AssertionError, 'PROTECTED_GUI'):
            probe.checked_origin('http://10.147.18.50:3080')

    def test_dsh_origin_is_read_from_ready_origin_shape(self):
        self.assertEqual(probe.checked_origin('http://127.0.0.1:41247'), 'http://127.0.0.1:41247')
        with self.assertRaisesRegex(AssertionError, 'ORIGIN_NOT_BARE'):
            probe.checked_origin('http://127.0.0.1:41247/login?token=x')


class LedgerTests(unittest.TestCase):
    def test_begin_is_keyed_by_the_request_object_not_id(self):
        ledger = probe.Ledger()
        request = rpc_request('request-1')
        first = ledger.begin(request)
        second = ledger.begin(request)
        self.assertIs(first, second)
        self.assertEqual(len(ledger.entries), 1)
        # Two distinct objects with identical content are two distinct requests;
        # an id(request)-keyed map could collapse or confuse them.
        twin = rpc_request('request-1')
        third = ledger.begin(twin)
        self.assertIsNot(first, third)
        self.assertEqual(len(ledger.entries), 2)
        self.assertEqual(ledger.by_request[request], first)
        self.assertEqual(ledger.by_request[twin], third)

    def test_identity_deduplicates_on_the_wire_rpc_id(self):
        ledger = probe.Ledger()
        observed = ledger.begin(rpc_request('request-1'))
        synthetic = ledger.begin(rpc_request('request-1'), identity='request-1')
        self.assertIs(observed, synthetic)
        self.assertEqual(len(ledger.entries), 1)

    def test_native_rejection_records_id_type_code(self):
        ledger = probe.Ledger()
        entry = ledger.begin(rpc_request('request-1'))
        ledger.finish(entry, 200, {'rpcId': 'request-1', 'result': {'ok': False, 'error': {'code': 'agent-studio/disabled'}}})
        self.assertEqual(entry['rejection_identity'], {'id': 'request-1', 'type': 'client-request',
                                                       'method': 'skills/list', 'code': 'agent-studio/disabled'})
        self.assertEqual(ledger.unexpected(), [])

    def test_path_alone_never_exempts_wrong_code_method_type(self):
        for body_method, code in [('skills/list', 'different-code'),
                                  ('session/prompt', 'agent-studio/disabled')]:
            ledger = probe.Ledger()
            request = Request(body={'type': 'client-request', 'rpcId': 'req-2', 'method': body_method})
            entry = ledger.begin(request)
            ledger.finish(entry, 200, {'result': {'ok': False, 'error': {'code': code}}})
            self.assertEqual(ledger.unexpected(), [entry])

    def test_expected_path_escape_uses_product_code_path_outside_binding(self):
        ledger = probe.Ledger()
        ledger.expect('expected-id', 'client-request', 'fs.read', 'path-outside-binding')
        for request_id, expected in [('expected-id', True), ('other-id', False)]:
            entry = ledger.begin(rpc_request(request_id, 'fs.read'))
            ledger.finish(entry, 200, {'rpcId': request_id,
                                       'result': {'ok': False, 'error': {'code': 'path-outside-binding'}}})
            self.assertIs(entry['expected_rejection'], expected)
            if not expected:
                self.assertEqual(ledger.unexpected(), [entry])
                ledger.entries.remove(entry)

    def test_wrong_escape_code_is_never_exempt(self):
        ledger = probe.Ledger()
        ledger.expect('expected-id', 'client-request', 'fs.read', 'path-outside-binding')
        entry = ledger.begin(rpc_request('expected-id', 'fs.read'))
        ledger.finish(entry, 200, {'rpcId': 'expected-id',
                                   'result': {'ok': False, 'error': {'code': 'invalid-relative-path'}}})
        self.assertEqual(ledger.unexpected(), [entry])

    def test_response_cannot_have_another_request_id(self):
        ledger = probe.Ledger()
        entry = ledger.begin(rpc_request('correct', 'fs.read'))
        with self.assertRaisesRegex(AssertionError, 'RPC_RESPONSE_ID_MISMATCH'):
            ledger.finish(entry, 200, {'rpcId': 'other', 'result': {'ok': True}})

    def test_sidebar_rejection_gets_separate_observer_id_and_exact_code(self):
        ledger = probe.Ledger()
        request = Request(url='http://127.0.0.1:4123/sidebar/api/changes.ops', body={'sessionId': 'session'})
        entry = ledger.begin(request)
        ledger.finish(entry, 409, {'ok': False, 'error': {'code': 'agent-studio/provider-unavailable'}})
        self.assertIsNone(entry['request_id'])
        self.assertEqual(entry['rejection_identity']['id'], entry['observer_id'])
        self.assertEqual(entry['rejection_identity']['type'], 'sidebar-http')
        self.assertEqual(ledger.unexpected(), [])

    def test_anonymous_401_is_only_exempt_with_exact_path_and_status(self):
        ledger = probe.Ledger()
        ledger.expect_status('/', 401)
        request = Request(url='http://127.0.0.1:4123/', body=None, method='GET')
        entry = ledger.begin(request)
        ledger.finish(entry, 401, None)
        self.assertTrue(entry['expected_rejection'])
        other = ledger.begin(Request(url='http://127.0.0.1:4123/health', body=None, method='GET'))
        ledger.finish(other, 401, None)
        self.assertFalse(other['expected_rejection'])
        self.assertEqual(ledger.unexpected(), [other])


class EndpointAuthorizationTests(unittest.TestCase):
    AUTH = {'kind': 'offline-protocol-fixture', 'enabled': True, 'baseURL': 'http://127.0.0.1:11434/v1'}

    def test_valid_loopback_fixture_is_normalized_not_refused(self):
        self.assertEqual(probe.validate_endpoint_authorization(self.AUTH),
                         {'kind': 'offline-protocol-fixture', 'enabled': True,
                          'baseURL': 'http://127.0.0.1:11434/v1'})

    def test_refusals_for_non_fixture_kind_missing_kind_disabled(self):
        for document, code in [
                ({'enabled': True, 'baseURL': 'http://127.0.0.1:11434/v1'}, 'ENDPOINT_AUTHORIZATION_KIND_MISSING'),
                ({'kind': 'something-else', 'enabled': True, 'baseURL': 'http://127.0.0.1:11434/v1'},
                 'ENDPOINT_AUTHORIZATION_KIND_INVALID'),
                ({'kind': 'offline-protocol-fixture', 'enabled': False, 'baseURL': 'http://127.0.0.1:11434/v1'},
                 'ENDPOINT_AUTHORIZATION_DISABLED'),
                ({'kind': 'offline-protocol-fixture', 'enabled': True}, 'ENDPOINT_AUTHORIZATION_BASE_URL_TYPE')]:
            with self.assertRaisesRegex(AssertionError, code):
                probe.validate_endpoint_authorization(document)

    def test_refusals_for_non_loopbase_urls(self):
        for base_url, code in [
                ('https://127.0.0.1:11434/v1', 'ENDPOINT_AUTHORIZATION_NOT_LOOPBACK_HTTP'),
                ('http://192.0.2.10:11434/v1', 'ENDPOINT_AUTHORIZATION_NOT_LOOPBACK'),
                ('http://model.example.invalid/v1', 'ENDPOINT_AUTHORIZATION_NOT_LOOPBACK'),
                ('http://127.0.0.1:11434/v1?x=1', 'ENDPOINT_AUTHORIZATION_BASE_URL_PARTS'),
                ('http://user:pw@127.0.0.1:11434/v1', 'ENDPOINT_AUTHORIZATION_BASE_URL_PARTS')]:
            with self.assertRaisesRegex(AssertionError, code):
                probe.validate_endpoint_authorization({'kind': 'offline-protocol-fixture',
                                                       'enabled': True, 'baseURL': base_url})

    def test_endpoint_class_and_note(self):
        self.assertEqual(probe.endpoint_class(None), 'public-https-endpoint')
        self.assertEqual(probe.endpoint_class(self.AUTH), 'loopback-offline-fixture')
        self.assertIn('回环', probe.endpoint_class_note('loopback-offline-fixture'))
        self.assertIn('不代表公网 https 端点已验收', probe.endpoint_class_note('loopback-offline-fixture'))
        self.assertIn('https', probe.endpoint_class_note('public-https-endpoint'))

    def test_product_config_must_match_the_file(self):
        probe.require_endpoint_consistency(
            self.AUTH, {'offline_fixture': {'kind': 'offline-protocol-fixture',
                                            'baseURL': 'http://127.0.0.1:11434/v1'}})
        with self.assertRaisesRegex(AssertionError, 'ENDPOINT_AUTHORIZATION_PRODUCT_MISMATCH'):
            probe.require_endpoint_consistency(
                self.AUTH, {'offline_fixture': {'kind': 'offline-protocol-fixture',
                                                'baseURL': 'http://127.0.0.1:9999/v1'}})
        with self.assertRaisesRegex(AssertionError, 'ENDPOINT_AUTHORIZATION_PRODUCT_MISSING'):
            probe.require_endpoint_consistency(self.AUTH, {'offline_fixture': None})
        probe.require_endpoint_consistency(None, {})
        with self.assertRaisesRegex(AssertionError, 'ENDPOINT_AUTHORIZATION_PRODUCT_MISMATCH'):
            probe.require_endpoint_consistency(None, {'offline_fixture': {'kind': 'offline-protocol-fixture',
                                                                         'baseURL': 'http://127.0.0.1:1/v1'}})


ROUTE = {'apiKeyEnv': 'STUDIO_MODEL_OLLAMA_LOCAL', 'displayName': 'Ollama local · qwen2.5-coder 7B',
         'api': 'openai-completions', 'baseURL': 'http://127.0.0.1:11434/v1',
         'models': [{'id': 'qwen2.5-coder:7b', 'name': 'qwen2.5-coder 7B', 'contextWindow': 196608,
                     'maxTokens': 16384, 'input': ['text'], 'reasoningEfforts': False}]}
AUTH = EndpointAuthorizationTests.AUTH


class LiveModelRouteTests(unittest.TestCase):
    def test_valid_loopback_route_with_authorization(self):
        selected = probe.validate_live_model_route('studio-model-fresh', ROUTE, 'qwen2.5-coder:7b', AUTH)
        self.assertEqual(selected['id'], 'qwen2.5-coder:7b')

    def test_public_https_route_needs_no_authorization(self):
        route = json.loads(json.dumps(ROUTE))
        route['baseURL'] = 'https://model.example.invalid/v1'
        probe.validate_live_model_route('studio-model-fresh', route, 'qwen2.5-coder:7b', None)

    def test_plain_http_without_the_seam_is_refused(self):
        with self.assertRaisesRegex(AssertionError, 'SCHEMA_MODEL_ENDPOINT_NOT_AUTHORIZED'):
            probe.validate_live_model_route('studio-model-fresh', ROUTE, 'qwen2.5-coder:7b', None)

    def test_authorization_baseurl_must_match_route_exactly(self):
        other = dict(AUTH, baseURL='http://127.0.0.1:9999/v1')
        with self.assertRaisesRegex(AssertionError, 'SCHEMA_MODEL_ENDPOINT_AUTHORIZATION_MISMATCH'):
            probe.validate_live_model_route('studio-model-fresh', ROUTE, 'qwen2.5-coder:7b', other)

    def test_non_loopback_http_never_passes_even_with_seam(self):
        route = json.loads(json.dumps(ROUTE))
        route['baseURL'] = 'http://model.example.invalid/v1'
        with self.assertRaisesRegex(AssertionError, 'SCHEMA_MODEL_ENDPOINT_NOT_LOOPBACK'):
            probe.validate_live_model_route('studio-model-fresh', route, 'qwen2.5-coder:7b', AUTH)

    def test_schema_drift_is_refused_with_explicit_codes(self):
        cases = [
            ('opencode-agent', ROUTE, 'qwen2.5-coder:7b', AUTH, 'SCHEMA_MODEL_PROVIDER_NAME'),
            ('studio-model-fresh', dict(ROUTE, api='anthropic'), 'qwen2.5-coder:7b', AUTH,
             'SCHEMA_MODEL_PROTOCOL'),
            ('studio-model-fresh', dict(ROUTE, retryPolicy={}), 'qwen2.5-coder:7b', AUTH,
             'SCHEMA_MODEL_RETRIES_NOT_ENABLED'),
            ('studio-model-fresh', dict(ROUTE, extraField=1), 'qwen2.5-coder:7b', AUTH,
             'SCHEMA_MODEL_ROUTE_FIELD_'),
            ('studio-model-fresh', dict(ROUTE, models=[]), 'qwen2.5-coder:7b', AUTH, 'SCHEMA_MODEL_LIST'),
            ('studio-model-fresh', dict(ROUTE, baseURL='http://127.0.0.1:11434/v1?x=1'),
             'qwen2.5-coder:7b', AUTH, 'SCHEMA_MODEL_ENDPOINT_PARTS'),
        ]
        for provider, route, model_id, authorization, code in cases:
            with self.assertRaisesRegex(AssertionError, code):
                probe.validate_live_model_route(provider, route, model_id, authorization)

    def test_model_entry_drift_is_refused(self):
        def mutated(**changes):
            route = json.loads(json.dumps(ROUTE))
            route['models'][0].update(changes)
            return route
        for changes, code in [
                ({'input': ['text', 'image']}, 'SCHEMA_MODEL_MODALITY'),
                ({'reasoningEfforts': True}, 'SCHEMA_MODEL_REASONING'),
                ({'contextWindow': 0}, 'SCHEMA_MODEL_LIMIT'),
                ({'id': 'bad id'}, 'SCHEMA_MODEL_ID'),
                ({'unexpected': 1}, 'SCHEMA_MODEL_FIELD_')]:
            with self.assertRaisesRegex(AssertionError, code):
                probe.validate_live_model_route('studio-model-fresh', mutated(**changes),
                                                'qwen2.5-coder:7b', AUTH)
        with self.assertRaisesRegex(AssertionError, 'SCHEMA_MODEL_NOT_REGISTERED'):
            probe.validate_live_model_route('studio-model-fresh', ROUTE, 'other-model', AUTH)


def write_private(path, text):
    descriptor = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, 'w') as handle:
        handle.write(text)


class LoadInputsTests(unittest.TestCase):
    def build(self, temp, fixture=None):
        root = temp / 'dsh'
        (root).mkdir(parents=True)
        (temp / 'coder').mkdir(parents=True)
        coder = temp / 'coder' / 'manifest.json'
        ready = {'pid': 4242, 'run_id': 'run-1', 'origin': 'http://127.0.0.1:41247',
                 'auth_file': str(root / 'login.url'), 'root': str(root),
                 'reconciliation': {'pending': 0}}
        write_private(root / 'ready.json', json.dumps(ready))
        write_private(root / 'login.url', 'http://127.0.0.1:41247/login?token=private-token-value\n')
        write_private(root / 'model-credentials.json', json.dumps(
            {'version': 1, 'references': {'STUDIO_MODEL_OLLAMA_LOCAL': 'placeholder'}, 'records': {}}))
        write_private(coder, json.dumps({'origin': 'https://10.147.18.50:19443',
                                         'workspace': {'id': 'ws-1'}}))
        write_private(root / 'coder-transport.json', json.dumps(
            {'version': 1, 'manifest': str(coder)}))
        if fixture is not None:
            write_private(root / 'offline-model-fixture.json', json.dumps(fixture))
        return root, temp / 'coder' / 'manifest.json', temp / 'browser-runs'

    def test_nothing_is_read_before_live_ready(self):
        with tempfile.TemporaryDirectory() as name:
            temp = Path(name)
            root, coder, out = self.build(temp)
            with mock.patch.object(probe, 'read_json') as read:
                with self.assertRaisesRegex(AssertionError, 'WAIT_FOR_LEAD_LIVE_READY'):
                    probe.load_inputs(root, out, False, fresh_root=temp, coder_manifest=coder, out_scope=temp)
                read.assert_not_called()

    def test_root_outside_the_fresh_family_is_refused_before_reads(self):
        with tempfile.TemporaryDirectory() as name:
            temp = Path(name)
            root, coder, out = self.build(temp)
            scope = temp / 'browser-runs'
            with mock.patch.object(probe, 'read_json') as read:
                for wrong_root in [temp / 'dsh-other', temp / 'dsh' / 'nested']:
                    with self.assertRaises(AssertionError):
                        probe.load_inputs(wrong_root, out, True, fresh_root=temp,
                                          coder_manifest=coder, out_scope=scope)
                with self.assertRaises(AssertionError):
                    probe.load_inputs(root, temp / 'elsewhere', True, fresh_root=temp,
                                      coder_manifest=coder, out_scope=scope)
                read.assert_not_called()

    def test_happy_path_without_fixture_is_public_https_class(self):
        with tempfile.TemporaryDirectory() as name:
            temp = Path(name)
            root, coder, out = self.build(temp)
            inputs = probe.load_inputs(root, out / 'run-1', True, fresh_root=temp,
                                       coder_manifest=coder, out_scope=temp)
            self.assertEqual(inputs['origin'], 'http://127.0.0.1:41247')
            self.assertEqual(inputs['coder_origin'], 'https://10.147.18.50:19443')
            self.assertEqual(inputs['login_file'], root / 'login.url')
            self.assertIsNone(inputs['authorization'])
            self.assertEqual(probe.endpoint_class(inputs['authorization']), 'public-https-endpoint')
            self.assertEqual(inputs['vault_references'], ['STUDIO_MODEL_OLLAMA_LOCAL'])

    def test_valid_loopback_fixture_is_loaded_and_labelled(self):
        with tempfile.TemporaryDirectory() as name:
            temp = Path(name)
            root, coder, out = self.build(temp, fixture=AUTH)
            inputs = probe.load_inputs(root, out / 'run-1', True, fresh_root=temp,
                                       coder_manifest=coder, out_scope=temp)
            self.assertEqual(inputs['authorization'], AUTH)
            self.assertEqual(probe.endpoint_class(inputs['authorization']), 'loopback-offline-fixture')

    def test_non_loopback_fixture_file_is_still_refused(self):
        for fixture, code in [
                (dict(AUTH, baseURL='http://192.0.2.10:11434/v1'), 'ENDPOINT_AUTHORIZATION_NOT_LOOPBACK'),
                ({'kind': 'not-the-fixture', 'enabled': True, 'baseURL': 'http://127.0.0.1:11434/v1'},
                 'ENDPOINT_AUTHORIZATION_KIND_INVALID'),
                ({'enabled': True, 'baseURL': 'http://127.0.0.1:11434/v1'}, 'ENDPOINT_AUTHORIZATION_KIND_MISSING'),
                (dict(AUTH, enabled=False), 'ENDPOINT_AUTHORIZATION_DISABLED')]:
            with tempfile.TemporaryDirectory() as name:
                temp = Path(name)
                root, coder, out = self.build(temp, fixture=fixture)
                with self.assertRaisesRegex(AssertionError, code):
                    probe.load_inputs(root, out / 'run-1', True, fresh_root=temp,
                                      coder_manifest=coder, out_scope=temp)

    def test_symlinked_login_file_is_refused(self):
        with tempfile.TemporaryDirectory() as name:
            temp = Path(name)
            root, coder, out = self.build(temp)
            target = temp / 'elsewhere.login'
            target.write_text('http://127.0.0.1:41247/login?token=private-token-value\n')
            (root / 'login.url').unlink()
            (root / 'login.url').symlink_to(target)
            with self.assertRaisesRegex(AssertionError, 'LOGIN_URL_FILE_NOT_READY'):
                probe.load_inputs(root, out / 'run-1', True, fresh_root=temp,
                                  coder_manifest=coder, out_scope=temp)

    def test_ready_json_schema_drift_is_refused(self):
        with tempfile.TemporaryDirectory() as name:
            temp = Path(name)
            root, coder, out = self.build(temp)
            good = json.loads((root / 'ready.json').read_text())
            for broken, code in [
                    (dict(good, extra=1), 'READY_SCHEMA_FIELDS_'),
                    ({key: value for key, value in good.items() if key != 'run_id'}, 'READY_SCHEMA_FIELDS_'),
                    (dict(good, pid=0), 'READY_SCHEMA_PID'),
                    (dict(good, auth_file=str(root / 'login-url.txt')), 'LOGIN_URL_FILE_NAME_'),
                    (dict(good, auth_file=str(temp / 'login.url')), 'LOGIN_URL_FILE_SCOPE'),
                    (dict(good, root=str(temp)), 'READY_ROOT_MISMATCH')]:
                write_private(root / 'ready.json', json.dumps(broken))
                with self.assertRaisesRegex(AssertionError, code):
                    probe.load_inputs(root, out / 'run-1', True, fresh_root=temp,
                                      coder_manifest=coder, out_scope=temp)


class ProxyDecisionTests(unittest.TestCase):
    ALLOWED = {'http://127.0.0.1:4123', 'https://10.147.18.50:19443'}

    def test_http_forward_and_refusals(self):
        self.assertEqual(probe.proxy_decision('http://127.0.0.1:4123/agent-studio-rpc/x', self.ALLOWED),
                         ('forward', None))
        self.assertEqual(probe.proxy_decision('http://10.147.18.50:3080/', self.ALLOWED),
                         ('refuse', 'PROTECTED_GUI_ORIGIN'))
        self.assertEqual(probe.proxy_decision('http://127.0.0.1:4124/x', self.ALLOWED),
                         ('refuse', 'UNAPPROVED_REQUEST_ORIGIN'))
        self.assertEqual(probe.proxy_decision('ftp://127.0.0.1:4123/x', self.ALLOWED),
                         ('refuse', 'UNAPPROVED_SCHEME'))
        self.assertEqual(probe.proxy_decision('http://127.0.0.1:4123/x?token=secret', self.ALLOWED),
                         ('forward', None))

    def test_connect_tunnel_decisions(self):
        self.assertEqual(probe.connect_decision('127.0.0.1', 4123, self.ALLOWED), ('forward', None))
        self.assertEqual(probe.connect_decision('10.147.18.50', 19443, self.ALLOWED), ('forward', None))
        self.assertEqual(probe.connect_decision('evil.test', 443, self.ALLOWED),
                         ('refuse', 'UNAPPROVED_CONNECT_TARGET'))
        self.assertEqual(probe.connect_decision('10.147.18.50', 3080, self.ALLOWED),
                         ('refuse', 'PROTECTED_GUI_ORIGIN'))


class SanitizerTests(unittest.TestCase):
    def test_auth_query_cookie_and_known_secret_never_survive(self):
        sanitizer = probe.Sanitizer(['unique-private-secret-123'])
        data = {'text': 'Error at http://host:123/a?token=unknown-value#fragment and unique-private-secret-123\nCookie: private-cookie',
                'token': 'keep-me-out', 'nested': ['https://user:password@host/path?q=secret'], 'nonce': 'public-nonce'}
        encoded = json.dumps(sanitizer.clean(data))
        for value in ['unknown-value', 'unique-private-secret-123', 'private-cookie', 'keep-me-out',
                      'password', 'fragment', '?q=']:
            self.assertNotIn(value, encoded)
        self.assertIn('public-nonce', encoded)
        self.assertIn('http://host:123/a', encoded)


class NonceTests(unittest.TestCase):
    def test_terminal_echo_cannot_prove_output(self):
        command = probe.single_line_python(probe.terminal_program('scratch.json'))
        self.assertNotIn('\n', command)
        self.assertNotIn('\r', command)
        self.assertIsNone(probe.terminal_nonce(command + '\n'))
        self.assertIsNone(probe.terminal_nonce('FRESH_TERMINAL_PROOF nonce\n'))
        nonce = 'a' * 48
        self.assertEqual(probe.terminal_nonce('\r\nFRESH_TERMINAL_PROOF ' + nonce + '\r\n'), nonce)

    def test_local_program_generates_unpredictable_proof_only_after_execution(self):
        # This is a local command-construction test, NOT a live remote check.
        with tempfile.TemporaryDirectory() as name:
            directory = Path(name)
            command = probe.single_line_python(probe.terminal_program('local-test-only.json'))
            self.assertFalse((directory / 'local-test-only.json').exists())
            result = subprocess.run(shlex.split(command), cwd=directory, capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 0)
            nonce = probe.terminal_nonce(result.stdout)
            self.assertIsNotNone(nonce)
            self.assertNotIn(nonce, command)
            value = json.loads((directory / 'local-test-only.json').read_text())
            self.assertEqual(value['nonce'], nonce)
            self.assertEqual(value['cwd'], str(directory))
            self.assertEqual(result.stderr, '')

    def test_relative_path_bounds(self):
        for value in ['../x', '/tmp/x', 'a//b', 'a/./b', 'a/../b', 'a\\b', '', 'a\0b']:
            with self.assertRaises(AssertionError):
                probe.safe_relative(value)
        self.assertEqual(probe.safe_relative('dir/test.py'), 'dir/test.py')


def recv_exact(sock, count):
    data = b''
    while len(data) < count:
        chunk = sock.recv(count - len(data))
        if not chunk:
            raise AssertionError('socket closed')
        data += chunk
    return data


class WebSocketTests(unittest.TestCase):
    """Framing regressions for the hand-rolled RFC6455 client, no browser."""

    def connected(self):
        """socketpair with the RFC6455 handshake completed concurrently (the
        client's constructor sends the upgrade request and waits for 101)."""
        server, client = socket.socketpair()
        handshaker = threading.Thread(target=self.handshake, args=(server,), daemon=True)
        handshaker.start()
        ws = probe.WebSocket('ws://127.0.0.1:1/devtools/page/x', sock=client)
        handshaker.join(5)
        self.assertFalse(handshaker.is_alive(), 'handshake did not complete')
        return server, ws

    def handshake(self, server):
        head = b''
        while b'\r\n\r\n' not in head:
            head += server.recv(65536)
        text = head.decode()
        self.assertIn('Upgrade: websocket', text)
        self.assertIn('Sec-WebSocket-Version: 13', text)
        self.assertNotIn('Origin:', text)
        key = re.search(r'Sec-WebSocket-Key: (\S+)', text).group(1)
        accept = base64.b64encode(hashlib.sha1(
            (key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode()).digest()).decode()
        server.sendall(('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n'
                        'Connection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n' % accept).encode())

    def server_frame(self, opcode, payload, fin=True):
        header = bytes([(0x80 if fin else 0) | opcode])
        if len(payload) < 126:
            header += bytes([len(payload)])
        elif len(payload) <= 0xFFFF:
            header += bytes([126]) + struct.pack('>H', len(payload))
        else:
            header += bytes([127]) + struct.pack('>Q', len(payload))
        return header + payload

    def read_client_frame(self, server):
        first = recv_exact(server, 2)
        self.assertTrue(first[1] & 0x80, 'client frames must be masked')
        length = first[1] & 0x7F
        if length == 126:
            length = struct.unpack('>H', recv_exact(server, 2))[0]
        elif length == 127:
            length = struct.unpack('>Q', recv_exact(server, 8))[0]
        mask = recv_exact(server, 4)
        masked = recv_exact(server, length)
        return first[0] & 0x0F, bytes(byte ^ mask[index % 4] for index, byte in enumerate(masked))

    def test_handshake_and_text_frames(self):
        server, ws = self.connected()
        message = json.dumps({'method': 'Page.loadEventFired', 'params': {}}).encode()
        server.sendall(self.server_frame(1, message))
        ws.send_text('ping-body-payload')
        opcode, payload = ws.read_message(idle_timeout=5)
        self.assertEqual(opcode, 1)
        self.assertEqual(json.loads(payload)['method'], 'Page.loadEventFired')
        sent_opcode, sent_payload = self.read_client_frame(server)
        self.assertEqual(sent_opcode, 1)
        self.assertEqual(sent_payload, b'ping-body-payload')

    def test_fragmented_message_and_ping_pong(self):
        server, ws = self.connected()
        part1 = b'{"id": 7, "result":'
        part2 = b' {"frame": true}}'
        server.sendall(self.server_frame(1, part1, fin=False))
        server.sendall(self.server_frame(0, part2))
        server.sendall(self.server_frame(9, b'keepalive'))  # ping
        opcode, payload = ws.read_message(idle_timeout=5)
        self.assertEqual(opcode, 1)
        self.assertEqual(json.loads(payload), {'id': 7, 'result': {'frame': True}})
        # The reassembled message returns first; the queued ping is drained by
        # the next read, which is what emits the pong.
        ws.read_message(idle_timeout=1)
        pong_opcode, pong_payload = self.read_client_frame(server)
        self.assertEqual(pong_opcode, 10)
        self.assertEqual(pong_payload, b'keepalive')

    def test_large_frame_and_idle_timeout(self):
        server, ws = self.connected()
        payload = b'x' * 200000  # > 65536 exercises the 64-bit extended length
        # The socketpair buffer is smaller than the frame: send concurrently.
        sender = threading.Thread(target=lambda: server.sendall(self.server_frame(1, payload)), daemon=True)
        sender.start()
        opcode, received = ws.read_message(idle_timeout=5)
        sender.join(5)
        self.assertEqual(opcode, 1)
        self.assertEqual(received, payload)
        started = time.monotonic()
        self.assertIsNone(ws.read_message(idle_timeout=0.3))
        self.assertLess(time.monotonic() - started, 5)


class SourceGuardTests(unittest.TestCase):
    """Structural regressions: stdlib only, request-object ledger, product codes."""

    def test_driver_imports_only_stdlib_and_the_shared_module(self):
        tree = ast.parse(FILE.read_text())
        modules = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                modules.update(alias.name.split('.')[0] for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                modules.add(node.module.split('.')[0])
        local = {'fresh_browser_common'}
        self.assertEqual(modules - local - set(sys.stdlib_module_names), set())
        self.assertNotIn('playwright', modules)

    def test_ledger_is_keyed_by_request_object_and_draft_defects_stay_fixed(self):
        common = Path(__file__).resolve().with_name('fresh_browser_common.py')
        source = FILE.read_text()
        common_text = common.read_text()
        self.assertIn('self.by_request[request]', common_text)
        # The defect was id(request) used as the ledger map key (ids are recycled).
        self.assertNotIn('by_request[id(', source)
        self.assertNotIn('by_request[id(', common_text)
        # The product's wire rejection code carries the studio namespace prefix;
        # the legacy unprefixed constant must not come back.
        self.assertIn("'agent-studio/path-outside-binding'", source)
        self.assertNotIn("require('path-outside-binding'", source)
        self.assertNotIn('invalid-relative-path', source)
        # The loopback fixture seam is validated and labelled, not blanket-refused.
        self.assertNotIn('OFFLINE_FIXTURE_REFUSED', source)
        self.assertIn('validate_endpoint_authorization', source)
        self.assertIn('model_endpoint_class', source)

    def test_run_keeps_cleanup_inside_the_browser_lifetime(self):
        tree = ast.parse(FILE.read_text())
        run = next(node for node in ast.walk(tree)
                   if isinstance(node, ast.FunctionDef) and node.name == 'run')
        outer = next(node for node in ast.walk(run) if isinstance(node, ast.Try) and node.finalbody)
        close_calls = [node for node in ast.walk(ast.Module(body=outer.finalbody, type_ignores=[]))
                       if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
                       and node.func.attr in {'close', 'stop'}]
        self.assertGreaterEqual(len(close_calls), 2)
        inner = [node for node in ast.walk(run) if isinstance(node, ast.Try) and node.finalbody]
        self.assertGreaterEqual(len(inner), 2, 'product cleanup must live in its own inner finally')

    def test_shared_module_imports_are_io_free_constants(self):
        common = Path(__file__).resolve().with_name('fresh_browser_common.py')
        tree = ast.parse(common.read_text())
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                self.assertTrue(all(alias.name.split('.')[0] in sys.stdlib_module_names
                                    for alias in node.names))
            elif isinstance(node, ast.ImportFrom):
                self.assertTrue(node.module.split('.')[0] in sys.stdlib_module_names
                                or node.module == '__future__')


if __name__ == '__main__':
    unittest.main()
