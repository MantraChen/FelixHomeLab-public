#!/usr/bin/env python3
import argparse
import fcntl
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from tempfile import NamedTemporaryFile

from deployment_mode import deployment_mode

ACCESS_KEYS = {'CF_ACCESS_TEAM', 'CF_ACCESS_AUD', 'CF_PORTAL_ACCESS_AUD', 'CF_DOCKER_ACCESS_AUD'}


def write_settings(target, contents):
    with NamedTemporaryFile(dir=target.parent, prefix='.access-',
                            delete=False) as output:
        temporary = Path(output.name)
        try:
            output.write(contents)
            output.close()
            temporary.replace(target)
        finally:
            temporary.unlink(missing_ok=True)


def running_access(container, previous):
    result = subprocess.run(
        ['sudo', '-n', 'docker', 'inspect', '--type', 'container',
         '--format', '{{json .Config.Env}}', container],
        check=True, capture_output=True, text=True,
    )
    values = {line.partition('=')[0]: line for line in json.loads(result.stdout)
              if line.partition('=')[0] in ACCESS_KEYS}
    previous_lines = previous.decode().splitlines()
    original = {line.partition('=')[0]: line for line in previous_lines
                if line.partition('=')[0] in ACCESS_KEYS}
    if original == values:
        return previous
    retained = [line for line in previous_lines if line.partition('=')[0] not in ACCESS_KEYS]
    return ('\n'.join(retained + list(values.values())) + '\n').encode()


def configure(parser, args, target):
    try:
        mode = deployment_mode(target.parent, 'portal')
    except ValueError as error:
        parser.error(str(error))
    if args.apply_container and mode != 'container':
        parser.error('--apply-container requires the portal container deployment')

    previous = target.read_bytes() if target.exists() else None
    settings = f'CF_ACCESS_TEAM={args.team}\nCF_ACCESS_AUD={args.aud}\n'
    audiences = {args.aud}
    previous_lines = previous.decode().splitlines() if previous is not None else []
    same_team = f'CF_ACCESS_TEAM={args.team}' in previous_lines
    for key, value in [('CF_PORTAL_ACCESS_AUD', args.portal_aud),
                       ('CF_DOCKER_ACCESS_AUD', args.docker_aud)]:
        if value is None and same_team:
            for line in previous_lines:
                match = re.fullmatch(rf'{key}=([a-f0-9]{{64}})', line)
                if match:
                    value = match[1]
                    break
        if value is None:
            continue
        if not re.fullmatch(r'[a-f0-9]{64}', value) or value in audiences:
            parser.error(f'Use a distinct, 64-character Application Audience tag for {key}')
        audiences.add(value)
        settings += f'{key}={value}\n'

    reload_command = None
    fallback = previous
    if mode == 'native':
        reload_command = ['systemctl', '--user', 'restart', 'felix-portal']
    elif args.apply_container:
        manifest = target.parent.parent / 'compose-portal' / 'compose.yaml'
        if previous is None or not manifest.is_file():
            parser.error('The existing Portal Compose and Access files are required')
        subprocess.run(['sudo', '-v'], check=True)
        compose = ['sudo', '-n', 'docker', 'compose', '-p', 'felix-portal',
                   '--env-file', '/dev/null', '-f', str(manifest)]
        subprocess.run(compose + ['config', '--quiet'], check=True)
        running = subprocess.run(compose + ['ps', '--status', 'running',
                                 '--quiet', 'portal'], check=True, capture_output=True, text=True)
        containers = running.stdout.split()
        if len(containers) != 1:
            parser.error('Exactly one Portal container must be running before applying Access settings')
        fallback = running_access(containers[0], previous)
        reload_command = compose + ['up', '-d', '--no-deps', '--no-build',
                                    '--pull', 'never', '--force-recreate',
                                    '--wait', '--wait-timeout', '90', 'portal']

    write_settings(target, settings.encode())
    if reload_command is None:
        print('Access configuration saved. Apply it in the approved Portal container maintenance window.')
        return

    try:
        subprocess.run(reload_command, check=True)
    except (OSError, subprocess.CalledProcessError, KeyboardInterrupt):
        if fallback is None:
            target.unlink()
        else:
            write_settings(target, fallback)
        print('Previous Access configuration restored. Restarting the previous deployment.',
              file=sys.stderr)
        subprocess.run(reload_command, check=True)
        raise
    print('Access validation configured; admin hosts still require application login.')


def main():
    parser = argparse.ArgumentParser(
        description='Configure Cloudflare Access team and application audience IDs.')
    parser.add_argument('--team', required=True)
    parser.add_argument('--aud', required=True)
    parser.add_argument('--portal-aud', help='Audience of the separate portal Access application')
    parser.add_argument('--docker-aud', help='Audience of the separate Docker management Access application')
    parser.add_argument('--apply-container', action='store_true',
                        help='Apply settings immediately to the running Portal container')
    args = parser.parse_args()
    if not re.fullmatch(r'[a-z0-9-]+\.cloudflareaccess\.com', args.team):
        parser.error('Use the full team.cloudflareaccess.com hostname')
    if not re.fullmatch(r'[a-f0-9]{64}', args.aud):
        parser.error('Use the 64-character Application Audience tag')
    os.umask(0o077)
    target = Path(os.environ.get('HOMELAB_ROOT', str(Path.home() / 'deploy/homelab'))) / 'shared/access.env'
    with target.with_name('.access.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            parser.error('Another Access configuration update is running')
        configure(parser, args, target)


if __name__ == '__main__':
    try:
        main()
    except subprocess.CalledProcessError as error:
        sys.exit(error.returncode)
    except KeyboardInterrupt:
        sys.exit(130)
