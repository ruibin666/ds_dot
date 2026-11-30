"""Local TLS acceptance. Requires a built ds-dot CLI, Caddy on PATH and curl."""
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile
import time
from contextlib import ExitStack
from urllib.request import Request, urlopen

gateway = Path(__file__).resolve().parents[1]
cli = gateway.parent / 'dsh-cli/bin/ds-dot'
domain = 'localhost'


def run(args, env, **kwargs):
    return subprocess.run(args, env=env, check=True, capture_output=True, text=True, **kwargs)


def launch(stack, args, env, log):
    process = subprocess.Popen(args, env=env, stdout=log, stderr=log)

    def stop():
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()

    stack.callback(stop)
    return process


def wait_for(process, probe):
    for _ in range(150):
        if process.poll() is not None:
            raise RuntimeError(f'{process.args[0]} exited with {process.returncode}')
        if probe():
            return
        time.sleep(0.1)
    raise TimeoutError('local listener did not become ready')


with tempfile.TemporaryDirectory(prefix='ds-dot-tls-') as tmp, ExitStack() as stack:
    root = Path(tmp)
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
    env = dict(os.environ, DSH_HOME=str(root/'instance'), DS_DOT_DOMAIN=domain,
               DS_DOT_BIND='127.0.0.1', DS_DOT_HTTPS_PORT=str(port),
               XDG_DATA_HOME=str(root/'data'), XDG_CONFIG_HOME=str(root/'config'))
    # Import the shipped site. Only the certificate issuer and process settings differ.
    cfg = root/'Caddyfile'
    cfg.write_text('''{
    admin off
    persist_config off
    local_certs
    skip_install_trust
    auto_https disable_redirects
    storage file_system {
        root "''' + str(root/'pki-store') + '''"
    }
}
import "''' + str(gateway/'caddy/Caddyfile') + '"\n')
    run(['caddy', 'validate', '--config', str(cfg)], env)
    password = secrets.token_urlsafe(32)
    run([cli, 'account', 'set-password'], env, input=password+'\n')
    log = stack.enter_context((root/'gateway.log').open('w'))
    backend = launch(stack, [cli, 'gateway', '--port', '0', '--proxy'], env, log)
    wait_for(backend, lambda: 'gateway proxy: http://127.0.0.1:3091' in (root/'gateway.log').read_text())
    caddy = launch(stack, ['caddy', 'run', '--config', cfg], env,
                   stack.enter_context((root/'caddy.log').open('w')))
    ca = root/'pki-store/pki/authorities/local/root.crt'
    base = f'https://{domain}:{port}'
    curl = ['curl', '--silent', '--show-error', '--max-time', '4', '--noproxy', '*',
            '--cacert', ca, '--resolve', f'{domain}:{port}:127.0.0.1']
    wait_for(caddy, lambda: ca.exists() and subprocess.run(
        curl+[base+'/'], capture_output=True, env=env).returncode == 0)

    def request(method, path, status, *, data=None, token=None):
        # Pass credentials through stdin so process arguments and console output stay clean.
        options = []
        if token:
            options.append('header = ' + json.dumps('Authorization: Bearer '+token))
        if data:
            options.extend(['header = "Content-Type: application/json"',
                            'data-binary = '+json.dumps(json.dumps(data))])
        response = run(curl+['--config', '-', '-X', method, '-w', '\n%{http_code}', base+path],
                       env, input='\n'.join(options)+'\n').stdout
        raw, code = response.rsplit('\n', 1)
        assert int(code) == status, (path, code)
        body = json.loads(raw) if raw else {}
        safe = dict(body)
        if 'access_token' in safe:
            safe['access_token'] = '<redacted>'
        print(method, path, code, json.dumps(safe, separators=(',', ':')) if raw else '<empty>')
        return body

    print('HTTPS certificate verified for', domain, 'on loopback port', port)
    def connect(password_input, expected, trusted=True):
        client_env = dict(env)
        client_env.pop('NODE_TLS_REJECT_UNAUTHORIZED', None)
        client_env.pop('NODE_EXTRA_CA_CERTS', None)
        if trusted:
            client_env['NODE_EXTRA_CA_CERTS'] = str(ca)
        result = subprocess.run([str(cli)+'-connect', 'remote', base], env=client_env,
                                capture_output=True, text=True, input=password_input+'\n', timeout=10)
        state = json.loads(result.stdout)
        assert state['state'] == expected, state
        assert result.returncode == (0 if expected == 'connected' else 1)
        assert password not in result.stdout + result.stderr
        print('CLI', expected, state.get('status'), state.get('code', ''))
        return state

    assert connect(password, 'connection_error', trusted=False)['code'] == 'tls_error'
    identity = connect(password, 'connected')
    assert connect('incorrect', 'login_required')['status'] == 401
    login = request('POST', '/api/v1/login/password', 200, data={'username':'admin', 'password':password})
    me = request('GET', '/api/v1/me', 200, token=login['access_token'])
    assert 'description' not in me and me['bot']['display_name'] == 'Dot' and me['bot']['avatar_url'] is None
    assert all(identity[key] == value for key, value in me.items())
    assert (me['account_id'], me['username']) == ('default', 'admin')
    request('POST', '/api/v1/login/password', 401, data={'username':'admin', 'password':'incorrect'})
    request('GET', '/api/v1/me', 401)
    grant = run([cli, 'gateway', 'login'], env).stdout.strip()
    request('POST', '/api/v1/login/local', 404, token=grant)
    local = next(line.split('ds-dot gateway: ')[1] for line in (root/'gateway.log').read_text().splitlines()
                 if line.startswith('ds-dot gateway: '))
    with urlopen(Request(local+'/api/v1/login/local', method='POST',
                         headers={'Authorization':'Bearer '+grant}), timeout=4) as res:
        assert res.status == 200
        local_token = json.load(res)['access_token']
    print('Local token on HTTPS listener')
    request('GET', '/api/v1/me', 401, token=local_token)
    request('GET', '/health/ready', 404)
    request('POST', '/api/v1/me', 405)
    for _ in range(3):
        connect('incorrect', 'login_required')
    assert connect('incorrect', 'rate_limited')['status'] == 429
    backend.terminate()
    backend.wait(timeout=5)
    print('Gateway stopped; checking edge filtering')
    request('POST', '/api/v1/login/local', 404, token=grant)
    request('GET', '/api/v1/me', 502)
    assert connect(password, 'offline')['status'] == 502
