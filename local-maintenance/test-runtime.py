import importlib.util
import json
from pathlib import Path
import tempfile
from unittest.mock import patch

runtime_path = Path(__file__).with_name('runtime.py')
spec = importlib.util.spec_from_file_location('pool_runtime', runtime_path)
runtime = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runtime)

with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    fork = root / 'fork'
    live = root / 'account-pool'
    for path in (fork, live):
        (path / 'dist').mkdir(parents=True)
    meta = {'pluginId': 'account-pool', 'builtWith': {'bbVersion': '0.51.0', 'pluginSdkVersion': '0.6.216'}}
    for path in (fork, live):
        (path / 'dist/server.meta.json').write_text(json.dumps(meta))
    plugins = {'plugins': [{'id': 'account-pool', 'source': 'builtin:account-pool', 'rootDir': str(live)}]}
    def fake_bb(*args):
        assert args == ('plugin', 'list', '--json'), args
        return json.dumps(plugins)
    with patch.object(runtime, 'bb', fake_bb):
        assert runtime.locate_runtime(fork) == ('0.51.0', live)
        print('PASS: active server selected without using CLI version or executable path')
        meta['builtWith']['bbVersion'] = '0.50.1'
        (fork / 'dist/server.meta.json').write_text(json.dumps(meta))
        try:
            runtime.locate_runtime(fork)
            raise AssertionError('Expected version mismatch refusal')
        except RuntimeError as err:
            assert 'different running' in str(err)
        print('PASS: incompatible package refused before changing runtime')
        meta['builtWith']['bbVersion'] = '0.51.0'
        meta['builtWith']['pluginSdkVersion'] = '0.6.157'
        (fork / 'dist/server.meta.json').write_text(json.dumps(meta))
        try:
            runtime.locate_runtime(fork)
            raise AssertionError('Expected SDK mismatch refusal')
        except RuntimeError as err:
            assert 'different running' in str(err)
        print('PASS: incompatible SDK refused before changing runtime')
