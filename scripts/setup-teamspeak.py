#!/usr/bin/env python3
"""Replace first-run TS3 branding through loopback ServerQuery, without a restart.

Only built-in default values are changed; existing custom settings, permissions,
channels and passwords are preserved. Query credentials never leave this process.
"""
import json
import os
import re
import socket
import sys
from pathlib import Path


ESCAPES = {'\\': '\\\\', '/': '\\/', ' ': '\\s', '|': '\\p',
           '\n': '\\n', '\r': '\\r', '\t': '\\t', '\v': '\\v', '\f': '\\f'}
UNESCAPES = {value[1]: key for key, value in ESCAPES.items()}


def escape(value):
    return ''.join(ESCAPES.get(char, char) for char in value)


def unescape(value):
    return re.sub(r'\\(.)', lambda match: UNESCAPES.get(match[1], match[0]), value)


def fields(record):
    return {key: unescape(value) for part in record.split(' ')
            if '=' in part for key, value in [part.split('=', 1)]}


def default_changes(info):
    changes = {}
    if info.get('virtualserver_name') == 'TeamSpeak ]I[ Server':
        changes['virtualserver_name'] = 'Felix HomeLab'
    if info.get('virtualserver_welcomemessage') == 'Welcome to TeamSpeak, check [URL]www.teamspeak.com[/URL] for latest information':
        status_url = os.environ.get('STATUS_URL', 'https://status.homelab.example.com')
        changes['virtualserver_welcomemessage'] = f'Welcome to Felix HomeLab. Service status: {status_url}'
    return changes


class Query:
    def __enter__(self):
        self.socket = socket.create_connection(('127.0.0.1', 10011), timeout=8)
        self.reader = self.socket.makefile('r', encoding='utf-8')
        if self.line() != 'TS3' or not self.line().startswith('Welcome'):
            raise RuntimeError('Unexpected ServerQuery greeting')
        return self

    def __exit__(self, *args):
        self.reader.close()
        self.socket.close()

    def line(self):
        while True:
            line = self.reader.readline(65537)
            if not line or len(line) > 65536:
                raise RuntimeError('Invalid ServerQuery response')
            if line.strip():
                return line.strip()

    def command(self, name, **params):
        command = name + ''.join(' ' + key + '=' + escape(value) for key, value in params.items())
        self.socket.sendall((command + '\n').encode('utf-8'))
        records = []
        for _ in range(100):
            line = self.line()
            if line.startswith('error '):
                code = fields(line).get('id')
                if code != '0':
                    # Do not echo a response, password or complete command.
                    raise RuntimeError('ServerQuery command failed (id=' + str(code) + ')')
                return records
            records.extend(fields(record) for record in line.split('|'))
        raise RuntimeError('ServerQuery response limit exceeded')


def main():
    log = Path(os.environ.get('HOMELAB_ROOT', str(Path.home() / 'deploy/homelab'))) / 'shared/ts3/startup.log'
    passwords = re.findall(r'password\s*=\s*"([^\"]+)"', log.read_text())
    if len(passwords) != 1:
        raise RuntimeError('Initial query credentials unavailable; use the TS3 administrator client instead')
    with Query() as query:
        query.command('login', client_login_name='serveradmin', client_login_password=passwords[0])
        query.command('use', sid='1')
        info, = query.command('serverinfo')
        changes = default_changes(info)
        if changes:
            query.command('serveredit', **changes)
            updated, = query.command('serverinfo')
            if any(updated.get(key) != value for key, value in changes.items()):
                raise RuntimeError('Server branding readback failed')
        print(json.dumps({'updated': list(changes), 'restartRequired': False}))


if __name__ == '__main__':
    try:
        main()
    except (OSError, RuntimeError, ValueError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
