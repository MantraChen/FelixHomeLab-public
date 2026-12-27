#!/usr/bin/env python3
"""Apply the reviewed x99 runtime/firewall patch; requires an interactive sudo.

Service credentials and databases are preserved. Firewall activation has a
five-minute automatic rollback unless a fresh SSH connection confirms it.
"""
import argparse
import glob
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import time

SERVICE_USER = os.environ.get('HOMELAB_USER', 'homelab')
SERVICE_UID = int(os.environ.get('HOMELAB_UID', '1000'))
SERVICE_GID = int(os.environ.get('HOMELAB_GID', '1000'))
DEPLOY_ROOT = Path(os.environ.get('HOMELAB_DEPLOY_ROOT', '/opt/deploy'))
BASE = Path(os.environ.get('HOMELAB_ROOT', str(DEPLOY_ROOT / 'homelab')))
BLOG_DIR = Path(os.environ.get('BLOG_DEPLOY_DIR', str(DEPLOY_ROOT / 'blog')))
BLOG_SERVICE = os.environ.get('BLOG_SERVICE', 'blog.service')
APP_DATA_DIR = Path(os.environ.get('APP_DATA_DIR', str(DEPLOY_ROOT / 'app/.data')))
STATE = BASE / 'shared/security-audit-20261111'
PROOF = STATE / 'firewall-confirmed'
RESULT = STATE / 'host-patch-result.json'
OLD_NODE = '/opt/nodejs/node-v24.21.0-linux-x64/bin/node'
NODE_VERSION = '24.22.2'
NODE_SHA = '48cc0e21e048790e54c0cf5749c2725005313d652651c40b7a21feb9697aaf75'

NBCALC_SYSTEMCTL = [
    'runuser', '-u', SERVICE_USER, '--', 'env', f'XDG_RUNTIME_DIR=/run/user/{SERVICE_UID}',
    f'DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/{SERVICE_UID}/bus', 'systemctl', '--user',
]


def run(args, **kwargs):
    return subprocess.run(args, check=True, text=True, **kwargs)


def canonical_digest(path):
    data = json.loads(Path(path).read_text())
    return hashlib.sha256(json.dumps(data, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def normalize_runtime_permissions(directory):
    # The release tar's top directory can be 0700. Root must make this public
    # runtime traversable before any non-root service is pointed at it.
    for root, directories, files in os.walk(directory):
        for path in [Path(root), *(Path(root) / name for name in directories + files)]:
            if path.is_symlink():
                continue
            mode = stat.S_IMODE(path.stat().st_mode)
            execute = 0o111 if path.is_dir() or mode & 0o111 else 0
            path.chmod((mode & ~0o022) | 0o444 | execute)


def patched_command(text):
    pattern = r'(?m)^(\s*command\s*=\s*[\'"]?)' + re.escape(OLD_NODE) + r'(?=[\'"]?(?:\s|$))'
    return re.sub(pattern, lambda match: match[1] + '/usr/local/bin/node', text)


def management_rules(network, client):
    subnet = ipaddress.ip_network(network, strict=True)
    address = ipaddress.ip_address(client)
    if subnet.version != 4 or not subnet.is_private or subnet.prefixlen < 24 or address not in subnet:
        raise ValueError('Management must be a private IPv4 /24 or smaller containing the current SSH client')
    return [['ufw', 'allow', 'from', str(subnet), 'to', 'any', 'port', str(port), 'proto', 'tcp']
            for port in (22, 1337, 80, 443)]


def wait_http(url, status=200):
    for _ in range(40):
        p = subprocess.run(['curl', '-sS', '--max-time', '3', '-o', '/dev/null', '-w', '%{http_code}', url], capture_output=True, text=True)
        if p.returncode == 0 and p.stdout == str(status):
            return
        time.sleep(.5)
    raise RuntimeError('Service readiness failed: ' + url)


def private_result(value):
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW
    with os.fdopen(os.open(RESULT, flags, 0o600), 'w') as output:
        json.dump(value, output, indent=2)
    os.chown(RESULT, SERVICE_UID, SERVICE_GID)
    os.chmod(RESULT, 0o600)


def rollback_firewall():
    # Timer runs this root-owned copy, never a user-writable deployment script.
    confirmed = PROOF.exists() and not PROOF.is_symlink() and PROOF.stat().st_uid == SERVICE_UID
    if not confirmed:
        run(['ufw', '--force', 'disable'])
        value = json.loads(RESULT.read_text()) if RESULT.exists() else {}
        value['firewall'] = 'rolled-back-no-SSH-confirmation'
        private_result(value)
        print('Firewall rolled back because no fresh SSH confirmation was received.')
    else:
        value = json.loads(RESULT.read_text()) if RESULT.exists() else {}
        value['firewall'] = 'enabled-confirmed'
        private_result(value)
        print('Fresh SSH confirmation found; firewall remains enabled.')


def supervisor_configs():
    config = Path('/etc/supervisor/supervisord.conf')
    import configparser
    parser = configparser.RawConfigParser(strict=False)
    parser.read(config)
    patterns = parser.get('include', 'files', fallback='').split()
    return [Path(name) for pattern in patterns for name in glob.glob(str(config.parent / pattern))]


def activate_blog(plan, backup):
    app = BLOG_DIR / 'app'
    candidate = BLOG_DIR / 'security-candidate-20261111'
    for name in ('package.json', 'package-lock.json'):
        if canonical_digest(app / name) != plan['blogBefore'][name]:
            raise RuntimeError('Blog changed since validation; refusing to overwrite it')
        if canonical_digest(candidate / name) != plan['blogAfter'][name]:
            raise RuntimeError('Blog candidate metadata changed after validation')
    parts = ['package.json', 'package-lock.json', 'node_modules', 'dist']
    if any(not (candidate / name).exists() or (candidate / name).is_symlink() for name in parts):
        raise RuntimeError('Blog candidate is incomplete')
    saved = backup / 'blog';saved.mkdir()
    moved = []
    run(['systemctl', 'stop', BLOG_SERVICE])
    try:
        for name in parts:
            os.rename(app / name, saved / name)
            try:
                os.rename(candidate / name, app / name)
            except Exception:
                os.rename(saved / name, app / name)
                raise
            moved.append(name)
        run(['systemctl', 'start', BLOG_SERVICE])
        wait_http('http://127.0.0.1:4321/')
    except Exception:
        run(['systemctl', 'stop', BLOG_SERVICE])
        for name in reversed(moved):
            os.rename(app / name, candidate / name)
            os.rename(saved / name, app / name)
        run(['systemctl', 'start', BLOG_SERVICE])
        raise


def apply(plan_path, recovery):
    if os.geteuid() != 0:
        raise RuntimeError('Run with sudo; the SSH user cannot modify host runtime/firewall services')
    os.umask(0o077)
    plan = json.loads(Path(plan_path).read_text())
    if not re.fullmatch(r'[0-9a-f]{40}', plan['homeLabCommit']) or not re.fullmatch(r'[0-9a-f]{40}', plan['blogCommit']):
        raise RuntimeError('A reviewed merged commit is required for both repositories')
    if (BASE / 'DEPLOYED_COMMIT').read_text().strip() != plan['homeLabCommit']:
        raise RuntimeError('Deploy the merged HomeLab commit before applying this plan')
    rules = management_rules(plan['managementNetwork'], plan['sshClient'])
    if 'Status: inactive' not in subprocess.check_output(['ufw', 'status'], text=True):
        raise RuntimeError('Firewall changed since audit; inspect existing policy before applying')
    archive = BASE / f'runtime/node-v{NODE_VERSION}-linux-x64.tar.xz'
    if hashlib.sha256(archive.read_bytes()).hexdigest() != NODE_SHA:
        raise RuntimeError('Node archive checksum mismatch')
    # Preflight all paths before stopping a service.
    blog_app = BLOG_DIR / 'app'
    blog_done = all(canonical_digest(blog_app / name) == digest for name, digest in plan['blogAfter'].items())
    if not blog_done and not (BLOG_DIR / 'security-candidate-20261111/dist/server/entry.mjs').exists():
        raise RuntimeError('Validated blog build is missing')
    backup = Path('/var/backups') / ('felix-security-' + time.strftime('%Y%m%dT%H%M%SZ', time.gmtime()))
    backup.mkdir(mode=0o700)
    shutil.copytree('/etc/ufw', backup / 'ufw')
    shutil.copy2('/etc/default/ufw', backup / 'ufw-default')
    import sqlite3
    databases = backup / 'databases';databases.mkdir()
    sources = []
    for directory in [BLOG_DIR / 'data', APP_DATA_DIR]:
        sources.extend(p for pattern in ('*.db', '*.sqlite', '*.sqlite3') for p in directory.glob(pattern) if not p.is_symlink())
    for index, path in enumerate(sources):
        source = sqlite3.connect('file:' + str(path) + '?mode=ro', uri=True)
        target = sqlite3.connect(databases / (str(index) + '-' + path.name))
        try:
            source.backup(target)
        finally:
            target.close();source.close()
    destination = Path('/opt/nodejs') / f'node-v{NODE_VERSION}-linux-x64'
    if destination.exists():
        if destination.is_symlink() or destination.stat().st_uid != 0:
            raise RuntimeError('Unexpected existing host Node directory')
    else:
        with tarfile.open(archive) as tar:
            tar.extractall('/opt/nodejs', filter='data')
        for root, directories, files in os.walk(destination):
            os.chown(root, 0, 0)
            for name in directories + files:
                os.lchown(Path(root) / name, 0, 0)
    node = destination / 'bin/node'
    normalize_runtime_permissions(destination)
    if subprocess.check_output([str(node), '--version'], text=True).strip() != 'v' + NODE_VERSION:
        raise RuntimeError('Host Node version mismatch')
    version = subprocess.check_output(['runuser', '-u', SERVICE_USER, '--', str(node), '--version'], text=True).strip()
    if version != 'v' + NODE_VERSION:
        raise RuntimeError('Service user cannot execute the patched Node runtime')
    nbcalc_status = subprocess.run([*NBCALC_SYSTEMCTL, 'is-active', '--quiet', 'nbcalc.service'])
    if nbcalc_status.returncode not in (0, 3, 4):
        nbcalc_status.check_returncode()
    recovery['nbcalcWasActive'] = nbcalc_status.returncode == 0
    links = {}
    for name in ('node', 'npm', 'npx'):
        link = Path('/usr/local/bin') / name
        if not link.is_symlink():
            raise RuntimeError('Expected existing host command symlink: ' + str(link))
        links[str(link)] = os.readlink(link)
    recovery['links'] = links
    (backup / 'node-symlinks.json').write_text(json.dumps(links, indent=2))
    for name in ('node', 'npm', 'npx'):
        link = Path('/usr/local/bin') / name
        temporary = link.with_name(name + '.felix-security-new')
        if temporary.exists() or temporary.is_symlink():
            raise RuntimeError('Unexpected pending Node symlink')
        temporary.symlink_to(destination / 'bin' / name)
        temporary.replace(link)
    changed_groups = set()
    for path in supervisor_configs():
        text = path.read_text();updated = patched_command(text)
        if text == updated:
            continue
        groups = re.findall(r'(?m)^\[program:([^\]]+)\]', text)
        if not groups or any('exambia' not in group.lower() for group in groups):
            raise RuntimeError('Unexpected Supervisor program sharing old Node command: ' + str(path))
        shutil.copy2(path, backup / ('supervisor-' + path.name))
        recovery.setdefault('configs', {})[str(path)] = str(backup / ('supervisor-' + path.name))
        recovery.setdefault('groups', set()).update(groups)
        path.write_text(updated)
        changed_groups.update(groups)
    if changed_groups:
        run(['supervisorctl', 'reread'])
        for group in sorted(changed_groups):
            run(['supervisorctl', 'update', group])
    # The current EXAMBIA launcher uses a version-specific absolute path.
    # Abort rather than silently leave that running on the vulnerable version.
    wait_http('http://127.0.0.1:3160/health')
    for attempt in range(30):
        old_active = []
        for proc in Path('/proc').glob('[0-9]*'):
            try:
                if str((proc / 'exe').resolve()) == OLD_NODE and 'exambia' in str((proc / 'cwd').resolve()):
                    old_active.append(proc.name)
            except (FileNotFoundError, PermissionError):
                pass
        if not old_active:
            break
        time.sleep(.5)
    else:
        raise RuntimeError('EXAMBIA old runtime is still active; Supervisor command was not migrated')
    if recovery['nbcalcWasActive']:
        run([*NBCALC_SYSTEMCTL, 'try-restart', 'nbcalc.service'])
        wait_http('http://127.0.0.1:3188/')
    recovery['runtimePassed'] = True
    if not blog_done:
        activate_blog(plan, backup)
    private_result({'node': NODE_VERSION, 'blogCommit': plan['blogCommit'], 'homeLabCommit': plan['homeLabCommit'],
                    'backup': str(backup), 'firewall': 'pending-SSH-confirmation'})
    # A root-owned timer helper avoids trusting a writable script in the future.
    helper = Path('/usr/local/libexec/felix-security-firewall-check.py')
    helper.parent.mkdir(exist_ok=True)
    if helper.is_symlink():
        raise RuntimeError('Unexpected timer helper symlink')
    shutil.copyfile(Path(__file__).resolve(), helper);os.chown(helper, 0, 0);helper.chmod(0o755)
    if PROOF.exists() or PROOF.is_symlink():
        PROOF.unlink()
    ipv6 = Path('/etc/default/ufw')
    text = ipv6.read_text()
    text = re.sub(r'(?m)^IPV6=.*$', 'IPV6=yes', text)
    if not re.search(r'(?m)^IPV6=yes$', text):
        text += '\nIPV6=yes\n'
    ipv6.write_text(text)
    # The audited policy was inactive. Back up and rebuild its stored user
    # rules so an old broad allow rule cannot override the intended boundary.
    run(['ufw', '--force', 'reset'])
    run(['ufw', 'default', 'deny', 'incoming'])
    run(['ufw', 'default', 'allow', 'outgoing'])
    run(['ufw', 'allow', 'in', 'on', 'lo'])
    for rule in rules:
        run(rule)
    run(['systemd-run', '--unit=felix-security-firewall-check', '--on-active=5m', '/usr/bin/python3', str(helper), '--check-firewall-proof'])
    try:
        run(['ufw', '--force', 'enable'])
        run(['ufw', 'status', 'verbose'])
    except Exception:
        run(['ufw', '--force', 'disable'])
        raise
    print('Host patches applied. Reconnect over SSH and verify services within five minutes; then create the private firewall confirmation file.')


def main(plan_path):
    recovery = {}
    try:
        apply(plan_path, recovery)
    except Exception:
        if not recovery.get('runtimePassed'):
            # A failed runtime switch must not leave production in spawn-error.
            for name, target in recovery.get('links', {}).items():
                link = Path(name)
                temporary = link.with_name(link.name + '.felix-security-rollback')
                temporary.symlink_to(target)
                temporary.replace(link)
            for name, saved in recovery.get('configs', {}).items():
                shutil.copy2(saved, name)
            if recovery.get('groups'):
                subprocess.run(['supervisorctl', 'reread'], check=False)
                for group in recovery['groups']:
                    subprocess.run(['supervisorctl', 'update', group], check=False)
                    subprocess.run(['supervisorctl', 'restart', group + ':*'], check=False)
            if recovery.get('links'):
                if recovery.get('nbcalcWasActive'):
                    subprocess.run([*NBCALC_SYSTEMCTL, 'restart', 'nbcalc.service'], check=False)
                print('Runtime activation failed; restored previous command links and Supervisor configuration.', file=sys.stderr)
        raise


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--plan')
    parser.add_argument('--check-firewall-proof', action='store_true')
    args = parser.parse_args()
    if args.check_firewall_proof:
        if os.geteuid() != 0:
            raise SystemExit('Root timer only')
        rollback_firewall()
    elif args.plan:
        main(args.plan)
    else:
        parser.error('Supply the reviewed private --plan')
