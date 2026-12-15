#!/usr/bin/env python3
"""Check the existing VPS env without exposing values; optionally add one disabled default."""
import argparse
import datetime
import json
import os
from pathlib import Path
import re
import shutil
import stat
parser = argparse.ArgumentParser()
parser.add_argument('--add-safe-defaults', action='store_true')
args = parser.parse_args()
p = Path(__file__).resolve().parent.parent / '.env'
if not p.is_file():
    raise SystemExit('Existing deploy/vps/.env is missing. Do not overwrite it with the example.')
text = p.read_text()
values = {}
for line in text.splitlines():
    match = re.match(r'^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.*)$', line)
    if match:
        values[match[1]] = match[2].strip().strip('"\'')
# ML_SERVICE_SECRET: the ML service now refuses to start without it (it used to silently run
# unauthenticated). NODE_ENV: Compose now passes it explicitly to the website container, so an
# unset value would override the image's own NODE_ENV=production with an empty string.
required = ['APP_DOMAIN', 'API_DOMAIN', 'ACME_EMAIL', 'POSTGRES_DB', 'POSTGRES_USER', 'POSTGRES_PASSWORD', 'REDIS_PASSWORD', 'DATABASE_URL', 'DIRECT_DATABASE_URL', 'REDIS_URL', 'JWT_SECRET', 'ML_SERVICE_SECRET', 'NODE_ENV']
# Not required: FILE_STORAGE_ROOT defaults to <cwd>/storage, i.e. /app/storage in the image
# (the mounted volume); APP_INTERNAL_URL is not read by any application code.
if values.get('UNNATIVIDYA_DOMAIN'):
    required += ['UNNATIVIDYA_DATABASE_URL', 'UNNATIVIDYA_SESSION_SECRET']
bad = [key for key in required if not values.get(key) or 'replace-with-' in values[key]]
if bad:
    raise SystemExit('Missing/placeholder values (values hidden): ' + ', '.join(bad))
if values.get('NODE_ENV') != 'production':
    raise SystemExit('NODE_ENV must be exactly "production" in deploy/vps/.env')
# Compose now hands most services an explicit variable list instead of the whole file. Any
# referenced name absent from .env becomes an empty string in that container; list them (names
# only) so an operator can confirm each is intentionally unset.
compose = (p.parent / 'docker-compose.yml').read_text()
referenced = sorted(set(re.findall(r'\$\{([A-Z][A-Z0-9_]*)\}', compose)))
unset = [key for key in referenced if key not in values]
if unset:
    print('Referenced by docker-compose.yml but not defined in .env (will be empty; fine only if intentionally unused): ' + ', '.join(unset))

# --- Communications P0 group 5 (G5_CREDENTIAL_CONTRACT.md §3.3; docs/runbooks/SECRET_KEYS.md) -----
# Warnings only (never a failure) and never a value: names, paths, owners and modes.
SECRET_FILE_UID = 1001  # the image's nextjs user (Dockerfile)
REPO_ROOT = p.parent.parent.parent
MASTER = 'MARKETPLACE_SECRET_ENCRYPTION_KEY'
warnings = []


def warn(message):
    warnings.append(message)


def same(a, b):
    return bool(values.get(a)) and values.get(a) == values.get(b)


if same('ML_SERVICE_SECRET', 'JWT_SECRET'):
    warn('ML_SERVICE_SECRET has the same value as JWT_SECRET. Give it its own random value (SECRET_KEYS.md section 6).')
if same('ML_SERVICE_SECRET', MASTER):
    warn('ML_SERVICE_SECRET has the same value as ' + MASTER + '. Give it its own random value (SECRET_KEYS.md section 6).')
if values.get(MASTER):
    sharing = sorted(k for k, v in values.items() if k not in (MASTER, 'ML_SERVICE_SECRET') and v == values[MASTER])
    if sharing:
        warn('These keys share the master key\'s value: ' + ', '.join(sharing) + '. Reissue them before G5 step 4 (SECRET_KEYS.md section 3).')


def inspect_secret_file(label, host_var, uid=SECRET_FILE_UID, folder_hint='/opt/unnatify-secrets/crm', users='web and worker', require_created=False):
    """Checks one host secret file (owner `uid`, mode 0400, inside a root-only 0700 folder) and its rotation date."""
    path = values.get(host_var, '')
    if not path:
        return None
    if not os.path.isabs(path):
        warn(host_var + ' must be an absolute path (Compose would resolve it against deploy/vps).')
        return None
    try:
        resolved = Path(path).resolve()
        if resolved == REPO_ROOT or REPO_ROOT in resolved.parents:
            warn(host_var + ' points inside the repository checkout; keep secret files under ' + folder_hint + '.')
    except (OSError, RuntimeError):
        pass
    try:
        folder = os.stat(os.path.dirname(path))
        if stat.S_IMODE(folder.st_mode) & 0o077:
            warn(label + ' folder ' + os.path.dirname(path) + ' has mode ' + oct(stat.S_IMODE(folder.st_mode))[2:] + '; expected 700.')
        if folder.st_uid != 0:
            warn(label + ' folder ' + os.path.dirname(path) + ' is not owned by root.')
        info = os.lstat(path)
    except FileNotFoundError:
        warn(host_var + ' is set but ' + path + ' does not exist: ' + users + ' will NOT start. Create it first or remove the line.')
        return None
    except PermissionError:
        warn('Cannot inspect ' + label + ' (' + path + ') as this user; rerun with sudo to check its owner and mode.')
        return None
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
        warn(label + ' ' + path + ' is not a regular file.')
        return None
    mode = stat.S_IMODE(info.st_mode)
    if mode != 0o400:
        warn(label + ' ' + path + ' has mode ' + oct(mode)[2:] + '; expected 400.')
    if info.st_uid != uid:
        warn(label + ' ' + path + ' is owned by uid ' + str(info.st_uid) + '; expected ' + str(uid) + ' (the container user).')
    created = Path(path + '.created')
    if created.is_file():
        try:
            day = datetime.date.fromisoformat(created.read_text().strip())
            age = (datetime.datetime.now(datetime.timezone.utc).date() - day).days
            if age >= 80:
                warn(label + ' was created ' + str(age) + ' days ago; rotate it before 90 days (SECRET_KEYS.md section 5).')
        except ValueError:
            warn(path + '.created is not a YYYY-MM-DD date.')
    elif require_created:
        warn(label + ' has no ' + path + '.created date file, so its 90-day rotation cannot be tracked. Write the key\'s creation date (YYYY-MM-DD, IAM shows it) there.')
    return path


keyring_path = inspect_secret_file('The keyring file', 'CRM_SECRET_KEYRING_HOST_FILE')
inspect_secret_file('The app-files AWS credentials file', 'CRM_AWS_APP_FILES_HOST_FILE')

# --- Communications P1/P2 secret files (RELEASE_RUNBOOK.md phase C; gap G-8) -------------------------
# The comm containers run as uid 10010; the CRM's copy of the signing keys is web's (uid 1001). AWS key
# files must carry a .created date so the 90-day rotation (P1 Q3) is warned about at 80 days.
COMM_FILE_UID = 10010
COMM_FOLDER = '/opt/unnatify-secrets/comm'
for label, host_var, needs_date in (
        ('The comm SES sender AWS credentials file', 'COMM_AWS_SES_SENDER_HOST_FILE', True),
        ('The comm SQS events AWS credentials file', 'COMM_AWS_SQS_EVENTS_HOST_FILE', True),
        ('The comm provisioner AWS credentials file', 'COMM_AWS_PROVISIONER_HOST_FILE', True),
        ('The comm tenant sender AWS credentials file', 'COMM_AWS_SENDER_TENANT_HOST_FILE', True),
        ('The comm database URL file', 'COMM_DATABASE_URL_HOST_FILE', False),
        ('The comm Redis URL file', 'COMM_REDIS_URL_HOST_FILE', False),
        ('The comm Redis password file', 'COMM_REDIS_PASSWORD_HOST_FILE', False),
        ('The comm signing keys file', 'COMM_SIGNING_KEYS_HOST_FILE', False)):
    if values.get(host_var, '') == '/dev/null':
        continue  # Compose's "not configured" default
    inspect_secret_file(label, host_var, uid=COMM_FILE_UID, folder_hint=COMM_FOLDER, users='the communications containers', require_created=needs_date)
inspect_secret_file("The CRM's comm signing keys file", 'CRM_COMM_SIGNING_KEYS_HOST_FILE', users='web')
for direct, host_var in (('SECRET_KEYRING_FILE', 'CRM_SECRET_KEYRING_HOST_FILE'),
                         ('AWS_SHARED_CREDENTIALS_FILE', 'CRM_AWS_APP_FILES_HOST_FILE'),
                         ('AWS_PROFILE', 'CRM_AWS_APP_FILES_HOST_FILE')):
    if values.get(direct):
        warn(direct + ' is set in .env, but docker-compose.yml sets it for web and worker from ' + host_var + '; set ' + host_var + ' instead.')
if values.get('CRM_AWS_APP_FILES_HOST_FILE') and (values.get('AWS_ACCESS_KEY_ID') or values.get('AWS_SECRET_ACCESS_KEY')):
    warn('AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY are still in .env next to the app-files credentials file; remove them once keyring-verify.sh shows s3 "ok".')
write_format = values.get('SECRET_WRITE_FORMAT', '')
if write_format not in ('', 'v1', 'v2'):
    warn('SECRET_WRITE_FORMAT must be v1 or v2.')
if write_format == 'v2' and not values.get('CRM_SECRET_KEYRING_HOST_FILE'):
    warn('SECRET_WRITE_FORMAT=v2 without CRM_SECRET_KEYRING_HOST_FILE: there is no keyring to write with.')
if not values.get(MASTER) and not values.get('CRM_SECRET_KEYRING_HOST_FILE'):
    warn(MASTER + ' is not set and no keyring file is configured: stored integration secrets cannot be read.')
if not values.get('CRM_SECRET_KEYRING_HOST_FILE'):
    # G5 review M6: images that ship scripts/secrets-rewrap.ts refuse to start in production without
    # the keyring, and deploy.sh refuses to deploy them while this line is missing.
    warn('CRM_SECRET_KEYRING_HOST_FILE is not set: CRM images with the G5 secret keyring will not start and deploy.sh refuses to deploy them. Create the keyring first (SECRET_KEYS.md, keyring-init.sh).')
if keyring_path:
    # Readable only as root. Compared in memory to spot .env lines that hold keyring material.
    try:
        with open(keyring_path) as handle:
            ring = json.load(handle)
        material = set()
        if isinstance(ring.get('legacyV1'), str):
            material.add(ring['legacyV1'])
        for entry in (ring.get('keys') or {}).values():
            if isinstance(entry, dict) and isinstance(entry.get('key'), str):
                material.add(entry['key'])
        holders = sorted(k for k, v in values.items() if k != MASTER and v and v in material)
        if holders:
            warn('These .env keys hold keyring key material: ' + ', '.join(holders) + '. Reissue them (SECRET_KEYS.md section 3, step 4).')
    except PermissionError:
        pass  # already reported above when not root
    except (OSError, ValueError, AttributeError):
        warn('The keyring file could not be parsed (content not shown); run keyring-add-key.sh --status.')
for message in warnings:
    print('WARN: ' + message)

if args.add_safe_defaults and 'UNNATIVIDYA_CMS_SETUP_TOKEN' not in values:
    backup = p.with_name('.env.before-upgrade-' + datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%S%fZ'))
    shutil.copy2(p, backup)
    os.chmod(backup, 0o600)
    with p.open('a') as out:
        out.write('\n# Blank keeps one-time website admin setup disabled. Existing admins are unaffected.\nUNNATIVIDYA_CMS_SETUP_TOKEN=\n')
    os.chmod(p, 0o600)
    print('Added disabled default: UNNATIVIDYA_CMS_SETUP_TOKEN. Existing values were preserved; backup created.')
else:
    print('No environment values changed.')
print('Required environment keys are present; values are not displayed.')
print('Duplicate rules and create APIs require no new secrets. Preserve JWT and encryption/signing keys.')
