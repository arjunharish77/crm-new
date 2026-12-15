#!/usr/bin/env python3
"""Communications P0 group 5 (G5_CREDENTIAL_CONTRACT.md §3.3, §3.4, §4.1): the CRM keyring file.

Run through keyring-init.sh / keyring-add-key.sh (root), never by hand. Key material is created
here from the OS random source and goes straight into the file: it is never printed, logged, put in
an argument or a shell variable. The legacy master key is read from deploy/vps/.env (or stdin) the
same way. Output names key ids, dates and modes only.

File (one line of JSON, exactly the contract's shape):
  {"current":"k202612","keys":{"k202612":{"key":"<base64 of 32 random bytes>","created":"2026-12-20"}},
   "legacyV1":"<the old MARKETPLACE_SECRET_ENCRYPTION_KEY value>"}
Location: <dir>/secret_keyring, dir root:root 0700, file owned by uid 1001 (the image's nextjs user)
with mode 0400. Every change is written to a new file and renamed into place (atomic); running
containers keep the old file until web and worker are recreated.

Subcommands: init, add, make-current, remove-key, remove-legacy, status, env-holders.
env-holders (the backup scripts, as root): names the lines of an env file that hold keyring key
material (legacyV1 or any keys.*.key), compared in memory; prints names only, never a value.
Exit codes: 0 ok, 2 usage/config, 3 refused (exists, invalid, unsafe), 4 write failed.
Environment (tests and non-standard installs only): KEYRING_DIR (default /opt/unnatify-secrets/crm),
KEYRING_OWNER_UID (default 1001).
Must run on Python 3.8+ (Ubuntu 22.04/24.04; the tests use macOS's 3.9).
"""
import argparse
import base64
import binascii
import datetime
import json
import os
import re
import secrets
import stat
import sys

KEY_ID_RE = re.compile(r'^[a-z0-9]{2,16}$')
# Reserved: the key-check canary's row for the legacy v1 key (src/lib/server/secret-keyring.ts).
RESERVED_KEY_IDS = {'legacyv1'}


def valid_key_id(key_id):
    return bool(KEY_ID_RE.match(str(key_id))) and str(key_id) not in RESERVED_KEY_IDS
DATE_RE = re.compile(r'^\d{4}-\d{2}-\d{2}$')
FILE_NAME = 'secret_keyring'
LEGACY_NAME = 'MARKETPLACE_SECRET_ENCRYPTION_KEY'


def fail(code, message):
    print('keyring: ERROR: ' + message, file=sys.stderr)
    sys.exit(code)


def say(message):
    print('keyring: ' + message)


def today():
    return datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%d')


def default_key_id():
    return 'k' + datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m')


def keyring_dir():
    return os.environ.get('KEYRING_DIR') or '/opt/unnatify-secrets/crm'


def owner_uid():
    raw = os.environ.get('KEYRING_OWNER_UID') or '1001'
    if not raw.isdigit():
        fail(2, 'KEYRING_OWNER_UID must be a number')
    return int(raw)


def is_root():
    return os.geteuid() == 0


# --- reading the legacy master key (never printed) -------------------------------------------------

def env_file_value(path, name):
    """The value Docker Compose's env_file would give `name`, or None. Refuses ambiguous forms."""
    try:
        with open(path, encoding='utf-8') as handle:
            lines = handle.read().splitlines()
    except OSError:
        fail(2, 'cannot read the env file ' + path)
    found = None
    pattern = re.compile(r'^\s*(?:export\s+)?' + re.escape(name) + r'\s*=(.*)$')
    for line in lines:
        match = pattern.match(line.rstrip('\r'))
        if match:
            found = match.group(1)
    if found is None:
        return None
    raw = found.strip()
    if len(raw) >= 2 and raw[0] == raw[-1] == "'":
        return raw[1:-1]
    if len(raw) >= 2 and raw[0] == raw[-1] == '"':
        inner = raw[1:-1]
        if '\\' in inner or '$' in inner or '"' in inner:
            fail(3, name + ' in the env file uses escapes or $ inside double quotes; Compose would rewrite it. '
                 'Pipe the running value instead: see --legacy-from-stdin (value not shown)')
        return inner
    value = raw.split(' #', 1)[0].rstrip()
    if any(ch in value for ch in '$"\'\\ \t'):
        fail(3, name + ' in the env file has quotes, spaces, $ or backslashes; Compose may rewrite it. '
             'Pipe the running value instead: see --legacy-from-stdin (value not shown)')
    return value


def legacy_from_stdin():
    data = sys.stdin.read()
    if data.endswith('\n'):
        data = data[:-1]
    if data.endswith('\r'):
        data = data[:-1]
    if '\n' in data:
        fail(3, 'stdin must hold exactly one line (the legacy master key); nothing was written')
    return data


# --- validation ------------------------------------------------------------------------------------

def decoded_key_length(value):
    try:
        return len(base64.b64decode(value, validate=True))
    except (binascii.Error, ValueError, TypeError):
        return -1


def validate(ring):
    """Problems with a keyring dict, as messages that name key ids only."""
    problems = []
    if not isinstance(ring, dict):
        return ['the file is not a JSON object']
    extra = sorted(set(ring) - {'current', 'keys', 'legacyV1'})
    if extra:
        problems.append('unexpected top-level fields: ' + ', '.join(extra))
    keys = ring.get('keys')
    if not isinstance(keys, dict) or not keys:
        problems.append('"keys" must be a non-empty object')
        keys = {}
    for key_id, entry in keys.items():
        if not valid_key_id(key_id):
            problems.append('key id is not ^[a-z0-9]{2,16}$ or is the reserved id legacyv1 (one id is malformed)')
            continue
        if not isinstance(entry, dict) or set(entry) != {'key', 'created'}:
            problems.append(key_id + ': must be {"key","created"}')
            continue
        if decoded_key_length(entry['key']) != 32:
            problems.append(key_id + ': key is not base64 of exactly 32 bytes')
        if not isinstance(entry['created'], str) or not DATE_RE.match(entry['created']):
            problems.append(key_id + ': created is not YYYY-MM-DD')
    current = ring.get('current')
    if not isinstance(current, str) or current not in keys:
        problems.append('"current" is not one of the key ids')
    if 'legacyV1' in ring and (not isinstance(ring['legacyV1'], str) or len(ring['legacyV1']) < 32):
        problems.append('"legacyV1" must be the old master key (32+ characters)')
    return problems


def describe(ring):
    keys = ring.get('keys', {})
    listed = ', '.join(k + ' (created ' + str(keys[k].get('created')) + ')' for k in sorted(keys))
    legacy = 'present (value not shown)' if 'legacyV1' in ring else 'absent'
    return 'current=' + str(ring.get('current')) + '; keys: ' + listed + '; legacyV1: ' + legacy


def new_key_entry():
    return {'key': base64.b64encode(secrets.token_bytes(32)).decode('ascii'), 'created': today()}


# --- files -----------------------------------------------------------------------------------------

def check_dir(path, create):
    if os.path.islink(path):
        fail(3, path + ' is a symlink; refusing')
    if not os.path.exists(path):
        if not create:
            fail(2, path + ' does not exist; run keyring-init.sh first')
        parent = os.path.dirname(path.rstrip('/'))
        if parent and not os.path.exists(parent):
            os.makedirs(parent, mode=0o700)
        os.mkdir(path, 0o700)
        if is_root():
            os.chown(path, 0, 0)
        os.chmod(path, 0o700)
        say('created ' + path + ' (0700)')
    info = os.stat(path)
    if not stat.S_ISDIR(info.st_mode):
        fail(3, path + ' is not a directory')
    if stat.S_IMODE(info.st_mode) & 0o077:
        fail(3, path + ' is open to group/others (mode ' + oct(stat.S_IMODE(info.st_mode))[2:]
             + '); fix with: sudo chmod 700 ' + path)
    if is_root() and info.st_uid != 0:
        fail(3, path + ' is not owned by root; fix with: sudo chown root:root ' + path)


def ring_path():
    return os.path.join(keyring_dir(), FILE_NAME)


def load(path):
    if os.path.islink(path):
        fail(3, path + ' is a symlink; refusing')
    if not os.path.isfile(path):
        fail(2, path + ' does not exist; run keyring-init.sh first')
    try:
        with open(path, encoding='utf-8') as handle:
            ring = json.load(handle)
    except (OSError, ValueError):
        fail(3, path + ' is unreadable or not valid JSON (content not shown)')
    problems = validate(ring)
    if problems:
        fail(3, path + ' is invalid: ' + '; '.join(problems))
    return ring


def file_report(path):
    info = os.stat(path)
    mode = stat.S_IMODE(info.st_mode)
    warnings = []
    if mode != 0o400:
        warnings.append('mode is ' + oct(mode)[2:] + ', expected 400')
    if info.st_uid != owner_uid():
        warnings.append('owner uid is ' + str(info.st_uid) + ', expected ' + str(owner_uid()))
    return 'mode ' + oct(mode)[2:] + ', uid ' + str(info.st_uid), warnings


def write(path, ring, replace):
    problems = validate(ring)
    if problems:
        fail(3, 'refusing to write an invalid keyring: ' + '; '.join(problems))
    body = json.dumps(ring, separators=(',', ':')) + '\n'
    directory = os.path.dirname(path)
    temp = os.path.join(directory, '.' + FILE_NAME + '.tmp-' + secrets.token_hex(6))
    fd = None
    try:
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o400)
        os.write(fd, body.encode('utf-8'))
        os.fsync(fd)
        os.close(fd)
        fd = None
        if is_root():
            os.chown(temp, owner_uid(), 0)
        os.chmod(temp, 0o400)
        if replace:
            os.replace(temp, path)
        else:
            try:
                os.link(temp, path)  # fails if the file appeared meanwhile: never overwrites
            except FileExistsError:
                fail(3, path + ' already exists; refusing to overwrite it')
            os.unlink(temp)
        dir_fd = os.open(directory, os.O_RDONLY)
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)
    except OSError as error:
        fail(4, 'writing the keyring failed (' + error.__class__.__name__ + ')')
    finally:
        if fd is not None:
            os.close(fd)
        if os.path.exists(temp):
            os.unlink(temp)
    if not is_root():
        say('not root (test mode): ownership left as the current user')


def remind_restart():
    say('web and worker still use the previous file until they are recreated: '
        'sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env up -d --no-deps --force-recreate --wait web worker')
    say('then update the OFFLINE copies of the keyring (password-manager entry and sealed printout), '
        'docs/runbooks/SECRET_KEYS.md section 2')


# --- subcommands -----------------------------------------------------------------------------------

def cmd_init(args):
    key_id = args.key_id or default_key_id()
    if not valid_key_id(key_id):
        fail(2, '--key-id must match ^[a-z0-9]{2,16}$ and must not be the reserved id legacyv1')
    path = ring_path()
    if os.path.lexists(path):
        fail(3, path + ' already exists; refusing to overwrite it (use keyring-add-key.sh to change it)')
    ring = {'current': key_id, 'keys': {key_id: None}}
    if args.no_legacy:
        legacy = None
    elif args.legacy_from_stdin:
        legacy = legacy_from_stdin()
    else:
        legacy = env_file_value(args.env_file, LEGACY_NAME)
        if legacy is None:
            fail(3, LEGACY_NAME + ' is not in ' + args.env_file + '. On an install that already stores '
                 'integration secrets the keyring MUST carry it as legacyV1; use --no-legacy only for a new, empty install')
    if legacy is not None:
        if len(legacy) < 32 or 'replace-with-' in legacy:
            fail(3, 'the legacy master key is shorter than 32 characters or a placeholder (value not shown); nothing was written')
        ring['legacyV1'] = legacy
    check_dir(keyring_dir(), create=True)
    if os.path.lexists(path):
        fail(3, path + ' already exists; refusing to overwrite it')
    ring['keys'][key_id] = new_key_entry()
    write(path, ring, replace=False)
    summary, warnings = file_report(path)
    say('created ' + path + ' (' + summary + '): ' + describe(ring))
    for warning in warnings:
        say('WARN: ' + warning)
    say('next: make the OFFLINE copies now (docs/runbooks/SECRET_KEYS.md section 2), then switch it on in deploy/vps/.env')


def cmd_add(args):
    path = ring_path()
    check_dir(keyring_dir(), create=False)
    ring = load(path)
    key_id = args.key_id or default_key_id()
    if not valid_key_id(key_id):
        fail(2, '--key-id must match ^[a-z0-9]{2,16}$ and must not be the reserved id legacyv1')
    if key_id in ring['keys']:
        fail(3, 'key id ' + key_id + ' already exists; pass a new one with --key-id (for example ' + key_id + 'b)')
    ring['keys'][key_id] = new_key_entry()
    write(path, ring, replace=True)
    say('added ' + key_id + ' (NOT current). ' + describe(ring))
    say('step 2 comes after web and worker have restarted with it: keyring-add-key.sh --make-current ' + key_id)
    remind_restart()


def cmd_make_current(args):
    path = ring_path()
    check_dir(keyring_dir(), create=False)
    ring = load(path)
    if args.key_id not in ring['keys']:
        fail(3, 'key id ' + args.key_id + ' is not in the keyring; add it first')
    if ring['current'] == args.key_id:
        say(args.key_id + ' is already current; nothing changed')
        return
    previous = ring['current']
    ring['current'] = args.key_id
    write(path, ring, replace=True)
    say('current is now ' + args.key_id + ' (was ' + previous + '). ' + describe(ring))
    say('rollback, if web or worker refuse to start: keyring-add-key.sh --make-current ' + previous)
    remind_restart()


def cmd_remove_key(args):
    if not args.yes:
        fail(2, '--remove-key needs --yes: only after the rewrap shows 0 rows under that key and 31 days have passed '
             '(the last backup that could need it has expired), or at once after a compromise')
    path = ring_path()
    check_dir(keyring_dir(), create=False)
    ring = load(path)
    if args.key_id not in ring['keys']:
        fail(3, 'key id ' + args.key_id + ' is not in the keyring')
    if ring['current'] == args.key_id:
        fail(3, 'refusing to remove the current key; make another key current first')
    del ring['keys'][args.key_id]
    write(path, ring, replace=True)
    say('removed ' + args.key_id + '. ' + describe(ring))
    say('rollback: put the entry back from the offline copy')
    remind_restart()


def cmd_remove_legacy(args):
    if not args.yes:
        fail(2, '--remove-legacy needs --yes: only 31 days after the rewrap left 0 v1/plaintext rows (G5 step 6)')
    path = ring_path()
    check_dir(keyring_dir(), create=False)
    ring = load(path)
    if 'legacyV1' not in ring:
        say('legacyV1 is already absent; nothing changed')
        return
    del ring['legacyV1']
    write(path, ring, replace=True)
    say('removed legacyV1. ' + describe(ring))
    say('rollback: put "legacyV1" back from the offline copy')
    remind_restart()


def cmd_status(_args):
    path = ring_path()
    check_dir(keyring_dir(), create=False)
    ring = load(path)
    summary, warnings = file_report(path)
    say(path + ' (' + summary + '): ' + describe(ring))
    for warning in warnings:
        say('WARN: ' + warning)
    if warnings:
        sys.exit(3)


ENV_NAME_RE = re.compile(r'^[A-Za-z0-9_]+$')


def env_holders(ring, env_text, equal):
    """Names of env lines holding keyring material. `equal`: the value (parsed exactly as
    backup-offsite.sh parses it: every CR removed, one pair of surrounding quotes stripped) equals a
    key. Otherwise: the raw line contains one anywhere (lines that are not NAME=... are named line:N)."""
    material = set(entry['key'] for entry in ring['keys'].values())
    if ring.get('legacyV1'):
        material.add(ring['legacyV1'])
    lines = env_text.split('\n')
    if lines and lines[-1] == '':
        lines.pop()
    names = []
    for number, raw in enumerate(lines, 1):
        line = raw.replace('\r', '')
        name = line.split('=', 1)[0] if '=' in line else ''
        valid = bool(ENV_NAME_RE.match(name))
        if equal:
            if not valid:
                continue
            value = line.split('=', 1)[1]
            if len(value) >= 2 and value[0] == value[-1] and value[0] in '"\'':
                value = value[1:-1]
            hit = value in material
        else:
            hit = any(item in line for item in material)
        if hit:
            label = name if valid else 'line:' + str(number)
            if label not in names:
                names.append(label)
    return names


def cmd_env_holders(args):
    ring = load(args.keyring)
    try:
        with open(args.env, encoding='utf-8', errors='surrogateescape', newline='') as handle:
            text = handle.read()
    except OSError:
        fail(2, 'cannot read the env file ' + args.env)
    for name in env_holders(ring, text, args.equal):
        print(name)


def main():
    parser = argparse.ArgumentParser(prog='keyring_tool.py')
    sub = parser.add_subparsers(dest='command')
    init = sub.add_parser('init')
    init.add_argument('--env-file', required=True)
    init.add_argument('--key-id')
    source = init.add_mutually_exclusive_group()
    source.add_argument('--legacy-from-stdin', action='store_true')
    source.add_argument('--no-legacy', action='store_true')
    add = sub.add_parser('add')
    add.add_argument('--key-id')
    make_current = sub.add_parser('make-current')
    make_current.add_argument('key_id')
    remove_key = sub.add_parser('remove-key')
    remove_key.add_argument('key_id')
    remove_key.add_argument('--yes', action='store_true')
    remove_legacy = sub.add_parser('remove-legacy')
    remove_legacy.add_argument('--yes', action='store_true')
    sub.add_parser('status')
    holders = sub.add_parser('env-holders')
    holders.add_argument('--keyring', required=True)
    holders.add_argument('--env', required=True)
    holders.add_argument('--equal', action='store_true')
    try:
        args = parser.parse_args()
    except SystemExit as error:
        sys.exit(2 if error.code else 0)
    handlers = {
        'init': cmd_init, 'add': cmd_add, 'make-current': cmd_make_current,
        'remove-key': cmd_remove_key, 'remove-legacy': cmd_remove_legacy, 'status': cmd_status,
        'env-holders': cmd_env_holders,
    }
    if args.command not in handlers:
        parser.print_usage(sys.stderr)
        sys.exit(2)
    os.umask(0o077)
    handlers[args.command](args)


if __name__ == '__main__':
    main()
