"""Run the JavaScript fixture generator and independent Python oracles on generated data."""
import json
from pathlib import Path
import subprocess
import sys
from uuid import uuid4


def main():
    script = Path(__file__).with_name('run_oracles.mjs')
    failures = 0
    directory = Path.cwd() / f'.markout-oracle-{uuid4().hex}'
    directory.mkdir()
    try:
        manifest = subprocess.check_output(['node', script, directory], encoding='utf-8')
        for check in json.loads(manifest):
            result = subprocess.run([sys.executable, '-I', *check['args']], capture_output=True, encoding='utf-8')
            if check['expected'] == 'pass':
                passed = result.returncode == 0
            else:
                passed = result.returncode != 0 and check['expected'] in result.stderr
            failures += not passed
            details = result.stdout.strip() or result.stderr.strip()
            print(f"{'PASS' if passed else 'FAIL'}  {check['name']}")
            if details:
                print(details.splitlines()[-1] if passed else details)
    finally:
        for entry in directory.iterdir():
            entry.unlink()
        directory.rmdir()
    return int(failures != 0)


if __name__ == '__main__':
    sys.exit(main())
