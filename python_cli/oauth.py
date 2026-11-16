"""Thin headless caller for the same product-core OAuth capability used by Desktop.

python -m python_cli.oauth start --provider codex [--open-browser]
python -m python_cli.oauth status --attempt-id <id>
No Electron import, local token store or independent refresh chain.
"""
import argparse
import json
import os
import urllib.request
from urllib.parse import urlsplit


def _request(path, method="POST", payload=None, timeout=40):
    base = os.environ.get("FLOPS_RUNTIME_URL", "http://127.0.0.1:18300").rstrip("/")
    address = urlsplit(base)
    if address.scheme != "http" or address.hostname not in {"127.0.0.1", "localhost", "::1"}:
        raise ValueError("Core endpoint must be local loopback")
    req = urllib.request.Request(base + path, data=json.dumps(payload or {}).encode(),
                                 headers={"Content-Type": "application/json"}, method=method)
    with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=timeout) as response:
        return json.load(response)


def main(argv=None, request=_request):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['start', 'status', 'cancel', 'complete', 'manage'])
    parser.add_argument('--provider', choices=['siwc', 'codex'])
    parser.add_argument('--attempt-id')
    parser.add_argument('--open-browser', action='store_true')
    parser.add_argument('--manual', action='store_true')
    parser.add_argument('--operation', choices=['status', 'refresh-models', 'disconnect'])
    args = vars(parser.parse_args(argv))
    action = args.pop('action')
    if action == 'complete':
        # Do not place authorization codes in argv / shell history.
        import getpass
        args['callback_url'] = getpass.getpass('完整回调地址（不回显）: ')
    result = request('/core/oauth/' + action, method='POST', payload=args, timeout=40)
    print(json.dumps(result, ensure_ascii=False))
    return result


if __name__ == '__main__':
    main()
